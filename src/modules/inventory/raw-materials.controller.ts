import { IsolationUtil as DataIsolator } from '../../utils/isolation.util';
import { Request, Response } from 'express';
import { InventoryService } from './inventory.service';
import { PurchaseLotsService } from './purchase-lots.service';
import prisma from '../../lib/prisma';
import { FranchiseService } from '../franchise/franchise.service';
import { AppError } from '../../middleware/error.middleware';
import { isSuperAdmin } from '../../utils/ownership.util';
import { assertBranchMayBuy, branchIdOf } from '../procurement/purchase-scope';


/**
 * Raw Materials Controller
 * Maps to InventoryItem model in Prisma
 */

const BRANCH_EDITABLE = ['name', 'sku', 'category', 'unit', 'minimumStock', 'gstRate', 'hsnCode', 'isActive'];

export class RawMaterialsController {
  /**
   * The branch owning an item about to be changed; null for HQ's. A branch
   * changes only materials it buys: the finished products it holds are HQ's.
   */
  private static async branchMaterialId(id: string, user: any): Promise<string | null> {
    const item = await prisma.inventoryItem.findUnique({ where: { id }, select: { franchiseId: true, category: true } });
    if (!isSuperAdmin(user) && item && !['RAW_MATERIAL', 'PACKAGING'].includes(item.category)) {
      throw new AppError('Finished products are managed by HQ.', 403);
    }
    return branchIdOf(item?.franchiseId);
  }

  
  static async getActiveFranchiseId(requestedId?: string): Promise<string> {
    // 1. Check if the specific requested ID exists
    if (requestedId && requestedId.length > 5) {
      const exists = await prisma.franchise.findUnique({ where: { id: requestedId } });
      if (exists) return requestedId;
    }

    // 2. Default to the one real HQ franchise (Franchise.isHQ) — the only
    // module-wide definition of HQ. No "first available franchise" or
    // silent auto-create-a-differently-named-HQ fallback: either the HQ
    // that already exists is used, or the caller finds out clearly that
    // one needs to be configured (via FranchiseService.create, which
    // enforces the single-HQ invariant) rather than a second, conflicting
    // "HQ" getting minted here under a different name/id.
    const hq = await FranchiseService.getHqFranchiseOrNull();
    if (hq) return hq.id;

    throw new Error('No HQ franchise is configured (Franchise.isHQ). Set isHQ=true on exactly one franchise first.');
  }

  /**
   * GET /api/raw-materials
   */
  static async getAll(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = DataIsolator.getFranchiseFilter(user);
      // HQ sees its own items; one branch (?franchiseId=<id>) or every branch (?franchiseId=all) on request.
      const asked = req.query.franchiseId as string | undefined;
      const franchiseId = franchiseFilter.franchiseId ?? (asked === 'all' ? undefined : (asked !== 'hq' && asked) || (await FranchiseService.getHqFranchiseOrNull())?.id);
      const includeInactive = req.query.includeInactive === 'true';
      // Callers picking a material to buy or to use as a recipe ingredient
      // (Purchase Orders, GRN's "Add Material", Recipe builder) pass this to
      // keep Finished Goods out of that list — a FG item isn't something HQ
      // procures from a vendor or feeds into another recipe. Item Master's
      // own listing omits it to keep showing every category for reconciliation.
      const excludeCategory = req.query.excludeCategory as string | undefined;
      const excludeCategories = excludeCategory ? excludeCategory.split(',') as any[] : undefined;
      const category = req.query.category as any;
      // Item Master must show the same stock figure the ledger would compute
      // (InventoryItem.currentStock is only a cache and can drift if some
      // code path ever updates it without a StockMovement) — so this reuses
      // InventoryService.getInventory(), which recomputes currentStock from
      // StockMovement on every read, instead of trusting the cached column
      // directly the way a plain findMany() here previously did.
      const items = await InventoryService.getInventory(franchiseId as any, includeInactive, excludeCategories, category);
      // Additive: lot-based valuation for Stock Hub (existing fields untouched).
      const lotSummaries = await PurchaseLotsService.getLotSummaries(items.map((i: any) => i.id));
      res.json(items.map((i: any) => ({
        ...i,
        lotSummary: PurchaseLotsService.summarize(i.currentStock || 0, i.costPrice || 0, lotSummaries.get(i.id)),
      })));
    } catch (error) {
      console.error('[RawMaterialsController.getAll] Error:', error);
      res.status(500).json({ 
        error: (error as Error).message,
        stack: process.env.NODE_ENV === 'development' ? (error as Error).stack : undefined 
      });
    }
  }

  /**
   * GET /api/raw-materials/:id/lots — purchase lots of one material for
   * Stock Hub's expandable batch details.
   */
  static async getLots(req: Request, res: Response) {
    try {
      res.json(await PurchaseLotsService.getMaterialLots(req.params.id));
    } catch (error) {
      const message = (error as Error).message;
      res.status(message === 'Material not found' ? 404 : 500).json({ error: message });
    }
  }

  static async create(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const enforcedId = await DataIsolator.enforceFranchiseMatch(user, req.body.franchiseId);
      const franchiseId = enforcedId || req.body.franchiseId || null;

      console.log(`[RawMaterials] Creating global/franchise item (franchise: ${franchiseId || 'GLOBAL'})`);

      const branchId = await branchIdOf(franchiseId);
      if (branchId) await assertBranchMayBuy(prisma, { name: req.body.name, sku: req.body.sku, category: req.body.category });

      let sku = req.body.sku || ('RM-' + Math.random().toString(36).substring(7).toUpperCase());
      
      // Ensure SKU is unique globally across item masters
      const existing = await prisma.inventoryItem.findFirst({ where: { sku } });
      if (existing) {
        sku += '-' + Math.random().toString(36).substring(9).toUpperCase();
      }

      const data = {
        name: req.body.name,
        sku: sku,
        unit: req.body.unit || 'kg',
        category: req.body.category || 'RAW_MATERIAL',
        franchiseId: franchiseId,
        minimumStock: req.body.minimumStock,
        // A branch's stock comes in by a goods receipt or HQ's transfer, not by typing it here.
        initialStock: branchId ? undefined : req.body.initialStock,
        hsnCode: req.body.hsnCode,
        gstRate: req.body.gstRate,
        costPrice: req.body.costPrice,
        basePrice: req.body.basePrice,
        userId: user.userId,
        warehouseId: req.body.binLocation || req.body.warehouseId,
      };
      
      const item = await InventoryService.createItem(data);
      console.log('[Procurement] Successfully created item:', item.id);
      res.status(201).json(item);
    } catch (error: any) {
      console.error('[Procurement] Create Item Error:', error);
      res.status((error as any).statusCode || 400).json({ 
        error: error.message,
        details: error.code // Prisma error codes are helpful
      });
    }
  }

  static async update(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const branchId = await RawMaterialsController.branchMaterialId(req.params.id, user);
      const { franchiseId: _owner, ...changes } = req.body || {};
      if (branchId) {
        await assertBranchMayBuy(prisma, { name: changes.name, sku: changes.sku, category: changes.category });
        for (const key of Object.keys(changes)) if (!BRANCH_EDITABLE.includes(key)) delete changes[key];
      }
      const item = await InventoryService.updateItem(req.params.id, {
        ...changes,
        userId: user?.userId
      });
      res.json(item);
    } catch (error) {
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message });
    }
  }

  static async delete(req: Request, res: Response) {
    try {
      await RawMaterialsController.branchMaterialId(req.params.id, (req as any).user);
      await InventoryService.deleteItem(req.params.id);
      res.json({ message: 'Raw material deleted' });
    } catch (error: any) {
      res.status((error as any).statusCode || 400).json({ error: error.message });
    }
  }

  static async deactivate(req: Request, res: Response) {
    try {
      await RawMaterialsController.branchMaterialId(req.params.id, (req as any).user);
      await InventoryService.deactivateItem(req.params.id);
      res.json({ message: 'Material marked as inactive' });
    } catch (error: any) {
      res.status((error as any).statusCode || 400).json({ error: error.message });
    }
  }

  static async activate(req: Request, res: Response) {
    try {
      await RawMaterialsController.branchMaterialId(req.params.id, (req as any).user);
      await InventoryService.activateItem(req.params.id);
      res.json({ message: 'Material reactivated' });
    } catch (error: any) {
      res.status((error as any).statusCode || 400).json({ error: error.message });
    }
  }

  static async getById(req: Request, res: Response) {
    console.log(`🔍 [RawMaterials] Fetching material by ID: ${req.params.id}`);
    try {
      const item = await InventoryService.getItemById(req.params.id);
      if (!item) {
        console.warn(`⚠️ [RawMaterials] Material not found: ${req.params.id}`);
        return res.status(404).json({ error: 'Material not found' });
      }
      console.log(`✅ [RawMaterials] Found material: ${item.name}`);
      res.json(item);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }
}
