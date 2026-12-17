import { Request, Response } from 'express';
import { assertBranchMayBuy, branchIdOf } from '../procurement/purchase-scope';
import { InventoryService } from './inventory.service';
import { IsolationUtil } from '../../utils/isolation.util';
import { WarehouseService } from '../warehouse/warehouse.service';
import { FranchiseService } from '../franchise/franchise.service';
import prisma from '../../lib/prisma';
import { assertCanActOnFranchise, requireNonNegativeNumber } from '../../utils/ownership.util';
import { actorFromUser } from '../../lib/audit-log';

function normalizeWarehouseName(s: string) {
  return s.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

export class InventoryController {
  static async getInventory(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      const franchiseId = franchiseFilter.franchiseId ?? (req.query.franchiseId as string | undefined);

      const category = req.query.category as string | undefined;
      const asOfDate = (req.query.asOfDate || req.query.endDate || req.query.dateTo) as string | undefined;

      // SUPER_ADMIN with no franchiseId means "global": every franchise's
      // stock, HQ and branches alike. Do NOT default to a single franchise
      // here — that would silently convert a global request into a
      // single-branch one. FRANCHISE_ADMIN always has franchiseId forced by
      // IsolationUtil above, so this only ever runs unscoped for SUPER_ADMIN.
      const items = await InventoryService.getInventory(franchiseId, false, undefined, category as any, asOfDate);
      res.json(items);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getItem(req: Request, res: Response) {
    try {
      const item = await InventoryService.getItemById(req.params.id);
      if (!item) return res.status(404).json({ error: 'Item not found' });
      // Audit C-08: franchise admins may only read their own franchise's items.
      await assertCanActOnFranchise((req as any).user, item.franchiseId, 'inventory item');
      res.json(item);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async createItem(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseId = await IsolationUtil.enforceFranchiseMatch(user, req.body.franchiseId);
      
      if (await branchIdOf(franchiseId)) await assertBranchMayBuy(prisma, req.body || {});

      const item = await InventoryService.createItem({ ...req.body, franchiseId });
      res.status(201).json(item);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async stockIn(req: Request, res: Response) {
    try {
      const { itemId, quantity, unit, type, note } = req.body;
      const target = typeof itemId === 'string' ? await prisma.inventoryItem.findUnique({ where: { id: itemId } }) : null;
      if (await branchIdOf(target?.franchiseId)) await assertBranchMayBuy(prisma, target!);
      const result = await InventoryService.stockIn({
        itemId,
        quantity,
        unit,
        type,
        note,
        userId: (req as any).user?.userId
      });
      res.json(result);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async stockOut(req: Request, res: Response) {
    try {
      const { itemId, quantity, unit, type, note } = req.body;
      const result = await InventoryService.stockOut({
        itemId,
        quantity,
        unit,
        type,
        note,
        userId: (req as any).user?.userId
      });
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async adjustment(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const { itemId, unit, note } = req.body || {};
      if (typeof itemId !== 'string' || !itemId.trim()) {
        return res.status(400).json({ error: 'itemId is required' });
      }
      // Audit C-08: reject NaN / negative / non-numeric counts outright.
      const newQuantity = requireNonNegativeNumber(req.body?.newQuantity, 'newQuantity');
      if (note !== undefined && note !== null && typeof note !== 'string') {
        return res.status(400).json({ error: 'note must be text' });
      }

      const item = await prisma.inventoryItem.findUnique({ where: { id: itemId }, select: { id: true, franchiseId: true } });
      if (!item) return res.status(404).json({ error: 'Item not found' });
      // Audit C-08: a franchise admin may adjust only its own franchise's stock.
      await assertCanActOnFranchise(user, item.franchiseId, 'inventory item');

      const result = await InventoryService.adjustStock({
        itemId,
        newQuantity,
        unit,
        note,
        userId: user?.userId,
        actor: actorFromUser(user),
        decreaseOnly: user?.role !== 'SUPER_ADMIN'
      });
      res.json(result);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getReconciliationSheet(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      const franchiseId = franchiseFilter.franchiseId || (req.query.franchiseId as string);
      if (!franchiseId) return res.status(400).json({ error: 'franchiseId is required' });

      const sheet = await InventoryService.getReconciliationSheet(franchiseId);
      res.json(sheet);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async submitReconciliation(req: Request, res: Response) {
    try {
      const { entries } = req.body || {};
      if (!Array.isArray(entries) || entries.length === 0) {
        return res.status(400).json({ error: 'entries must be a non-empty array' });
      }
      for (const e of entries) {
        if (!e || typeof e.itemId !== 'string') return res.status(400).json({ error: 'Each entry needs an itemId' });
        e.physicalCount = requireNonNegativeNumber(e.physicalCount, `physicalCount for ${e.itemId}`);
      }
      const results = await InventoryService.submitReconciliation(entries, (req as any).user?.userId, actorFromUser((req as any).user));
      res.json(results);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  }

  static async getMovements(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const { itemId, type } = req.query;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      const franchiseId = franchiseFilter.franchiseId || (req.query.franchiseId as string);

      const filters: any = {};
      if (itemId) filters.itemId = itemId;
      if (type) filters.movementType = type;
      if (franchiseId) filters.item = { franchiseId };

      const startDate = (req.query.startDate || req.query.dateFrom) as string | undefined;
      const endDate = (req.query.endDate || req.query.dateTo || req.query.asOfDate) as string | undefined;

      if (startDate || endDate) {
        const dateFilter: any = {};
        if (startDate) {
          const startBoundary = /^\d{4}-\d{2}-\d{2}$/.test(startDate)
            ? new Date(`${startDate}T00:00:00.000+05:30`)
            : new Date(startDate);
          dateFilter.gte = startBoundary;
        }
        if (endDate) {
          const endBoundary = /^\d{4}-\d{2}-\d{2}$/.test(endDate)
            ? new Date(`${endDate}T23:59:59.999+05:30`)
            : new Date(endDate);
          dateFilter.lte = endBoundary;
        }
        filters.createdAt = dateFilter;
      }

      const movements = await InventoryService.getMovements(filters);
      res.json(movements);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getAlerts(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      const franchiseId = franchiseFilter.franchiseId || (req.query.franchiseId as string);

      const alerts = await InventoryService.getAlerts(franchiseId, {
        category: req.query.category as any,
        asOfDate: (req.query.asOfDate || req.query.endDate || req.query.dateTo) as string | undefined
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(alerts);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
  // SUPER_ADMIN: general selectors resolve only the HQ primary warehouse.
  // Dedicated monitoring may explicitly request scope=FRANCHISE and receives
  // only non-HQ franchise primary warehouses. Warehouse has no franchiseId
  // column, so both scopes are derived through the reverse primary relation.
  // FRANCHISE_ADMIN: only their own franchise's primary warehouse (or an
  // empty list if none is set) — resolved from the authenticated user via
  // IsolationUtil, never from a client-supplied franchiseId.
  static async getWarehouses(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      const includeInactive = req.query.includeInactive === 'true' || req.query.all === 'true';
      const scope = (req.query.scope as string || '').toUpperCase();

      if (franchiseFilter.franchiseId) {
        const franchise = await prisma.franchise.findUnique({
          where: { id: franchiseFilter.franchiseId },
          select: { 
            name: true, 
            primaryWarehouse: { 
              select: { 
                id: true, 
                name: true, 
                code: true, 
                status: true, 
                location: true, 
                type: true, 
                createdAt: true,
                updatedAt: true,
                bins: { select: { id: true } }
              } 
            } 
          },
        });
        if (!franchise?.primaryWarehouse || (!includeInactive && franchise.primaryWarehouse.status !== 'ACTIVE')) {
          return res.json([]);
        }
        const pw = franchise.primaryWarehouse;
        return res.json([{
          id: pw.id,
          name: pw.name,
          code: pw.code,
          status: pw.status,
          location: pw.location,
          type: pw.type,
          createdAt: pw.createdAt,
          updatedAt: pw.updatedAt,
          binsCount: pw.bins?.length || 0,
          franchiseId: franchiseFilter.franchiseId,
          franchiseName: franchise.name,
        }]);
      }

      const statusCondition = includeInactive
        ? (req.query.status && req.query.status !== 'ALL' ? { status: req.query.status as string } : {})
        : (req.query.status ? { status: req.query.status as string } : { status: 'ACTIVE' });

      const warehouses = await prisma.warehouse.findMany({
        where: statusCondition,
        include: {
          primaryForFranchises: { select: { id: true, name: true, isHQ: true } },
          bins: { select: { id: true } },
          _count: { select: { inventoryBatches: true, movements: true } }
        },
        orderBy: { createdAt: 'desc' }
      });

      const forGRN = req.query.forGRN === 'true';
      // HQ working in one branch's books picks that branch's warehouse.
      const asked = req.query.franchiseId as string | undefined;
      const branchId = asked && asked !== 'hq' && asked !== 'all' ? asked : null;

      const result = warehouses
        .map((w: any) => {
          const { primaryForFranchises, bins, _count, ...rest } = w;
          const nonHqOwner = primaryForFranchises?.find((f: any) => !f.isHQ);
          const hqOwner = primaryForFranchises?.find((f: any) => f.isHQ);
          const owner = nonHqOwner || hqOwner;
          return {
            ...rest,
            binsCount: bins?.length || 0,
            batchCount: _count?.inventoryBatches || 0,
            movementsCount: _count?.movements || 0,
            franchiseId: owner?.id ?? null,
            franchiseName: owner?.name ?? null,
            isFranchise: !!nonHqOwner,
            isCentral: !!hqOwner,
          };
        })
        .filter((w: any) => {
          if (branchId) return w.franchiseId === branchId;
          if (scope === 'FRANCHISE') return w.isFranchise;
          if (forGRN || scope === 'HQ' || !scope) return w.isCentral;
          return false;
        });

      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getWarehouseStock(req: Request, res: Response) {
    try {
      const report = await InventoryService.getWarehouseStockReport(req.params.id);
      res.json(report);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  }

  static async getNextWarehouseCode(req: Request, res: Response) {
    try {
      const code = await WarehouseService.previewNextWarehouseCode();
      res.json({ code });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async createWarehouse(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      if (user?.role === 'SUPER_ADMIN') {
        return res.status(403).json({ error: 'Super Admin warehouse creation is disabled. Manage the existing Central Warehouse instead.' });
      }
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      const { name, location, type, code, status } = req.body;
      let franchiseId = req.body.franchiseId;
      if (franchiseFilter.franchiseId) {
        franchiseId = franchiseFilter.franchiseId;
      }
      const warehouse = await WarehouseService.create({ name, location, type, code, status, franchiseId });
      res.status(201).json(warehouse);
    } catch (error: any) {
      if (error.code === 'P2002') {
        return res.status(400).json({ error: 'A warehouse with that name already exists.' });
      }
      const isValidationError = /required|already exists|not found|already has a primary/i.test(error.message || '');
      res.status(isValidationError ? 400 : 500).json({ error: error.message });
    }
  }

  static async updateWarehouse(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const user = (req as any).user;
      if (user?.role === 'SUPER_ADMIN') {
        const hq = await FranchiseService.getHqFranchise();
        if (hq.primaryWarehouseId !== id) return res.status(403).json({ error: 'Only the Central Warehouse can be managed here.' });
      }
      const { name, location, type, status } = req.body;

      let nameKey: string | undefined;
      if (name !== undefined) {
        if (!name.trim()) {
          return res.status(400).json({ error: 'Warehouse name is required' });
        }
        nameKey = normalizeWarehouseName(name);
        const clash = await prisma.warehouse.findUnique({ where: { nameKey } });
        if (clash && clash.id !== id) {
          return res.status(400).json({ error: `A warehouse named "${clash.name}" already exists. Use that one instead of creating a near-duplicate.` });
        }
      }

      const updateData: any = {};
      if (name !== undefined) {
        updateData.name = name.trim();
        updateData.nameKey = nameKey;
      }
      if (location !== undefined) updateData.location = location ? location.trim() : null;
      if (type !== undefined) updateData.type = type;
      if (status !== undefined) {
        const normalized = String(status).toUpperCase().trim();
        if (normalized === 'ACTIVE' || normalized === 'INACTIVE') {
          updateData.status = normalized;
        }
      }

      const warehouse = await prisma.warehouse.update({
        where: { id },
        data: updateData
      });
      res.json(warehouse);
    } catch (error: any) {
      if (error.code === 'P2002') {
        return res.status(400).json({ error: 'A warehouse with that name already exists.' });
      }
      res.status(500).json({ error: error.message });
    }
  }

  static async deleteWarehouse(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const user = (req as any).user;
      if (user?.role === 'SUPER_ADMIN') {
        const hq = await FranchiseService.getHqFranchise();
        if (hq.primaryWarehouseId !== id) return res.status(403).json({ error: 'Only the Central Warehouse can be managed here.' });
        return res.status(400).json({ error: 'The configured Central Warehouse cannot be deleted.' });
      }
      await prisma.warehouse.delete({
        where: { id }
      });
      res.json({ message: 'Warehouse deleted successfully' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getRawMaterialStockSummary(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      // No franchise = no filter (see everything), same rule raw-materials.controller.ts
      // already uses — previously this substituted an arbitrary franchise
      // instead, which silently hid stock that lives under a different one.
      let franchiseId = franchiseFilter.franchiseId || (req.query.franchiseId as string) || undefined;
      if (franchiseId === 'undefined' || franchiseId === 'null') franchiseId = undefined;
      const warehouseId = (req.query.warehouseId as string) || undefined;
      let category = (req.query.category as any) || undefined;
      if (category === 'undefined' || category === 'null') category = undefined;

      const summary = await InventoryService.getRawMaterialStockSummary(warehouseId, franchiseId, category);
      res.json(summary);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getRawMaterialConsumption(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      const franchiseId = franchiseFilter.franchiseId || (req.query.franchiseId as string) || undefined;
      const warehouseId = (req.query.warehouseId as string) || undefined;
      const category = (req.query.category as any) || undefined;
      const startDate = (req.query.startDate || req.query.dateFrom) as string | undefined;
      const endDate = (req.query.endDate || req.query.dateTo) as string | undefined;

      const consumption = await InventoryService.getRawMaterialConsumption(warehouseId, franchiseId, category, startDate, endDate);
      res.json(consumption);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  // Chronological ledger across every item category by default (Raw
  // Material, Packaging, Semi-Finished, Finished Good) — pass ?category=
  // to narrow it back down to one, same as the old raw-materials-only view.
  static async getRawMaterialLedger(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);
      // No franchise = no filter (see everything) for SUPER_ADMIN — same rule
      // as getInventory/getRawMaterialStockSummary above. Previously this
      // substituted HQ (or any franchise) instead, silently hiding every
      // other branch's movements from a "global" ledger request.
      const franchiseId = franchiseFilter.franchiseId || (req.query.franchiseId as string) || undefined;
      const { itemId, category } = req.query;

      const ledger = await InventoryService.getInventoryLedger(
        franchiseId,
        itemId as string | undefined,
        category as any
      );
      res.json(ledger);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
}

