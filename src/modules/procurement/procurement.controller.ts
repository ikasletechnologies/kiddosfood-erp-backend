import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { ProcurementService } from './procurement.service';
import { IsolationUtil } from '../../utils/isolation.util';
import { isSuperAdmin } from '../../utils/ownership.util';
import { vendorScope } from './purchase-scope';
import { actorFromUser } from '../../lib/audit-log';

const branchOfVendor = async (id: unknown) => typeof id === 'string' && id
  ? (await prisma.vendor.findUnique({ where: { id }, select: { franchiseId: true } }))?.franchiseId : null;

export class ProcurementController {
  // --- Supplier (Vendor) Management ---
  static async createVendor(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      // A branch's vendor is always its own, whatever the request says.
      const franchiseId = isSuperAdmin(user) ? req.body?.franchiseId : await IsolationUtil.enforceFranchiseMatch(user);
      const vendor = await ProcurementService.createVendor({ ...req.body, franchiseId });
      res.status(201).json(vendor);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getAllVendors(req: Request, res: Response) {
    try {
      const vendors = await ProcurementService.getVendors(await vendorScope((req as any).user, req.query.franchiseId));
      res.json(vendors);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getVendorById(req: Request, res: Response) {
    try {
      const vendor = await ProcurementService.getVendorById(req.params.id);
      if (!vendor) return res.status(404).json({ error: 'Vendor not found' });
      res.json(vendor);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async updateVendor(req: Request, res: Response) {
    try {
      const vendor = await ProcurementService.updateVendor(req.params.id, req.body);
      res.json(vendor);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async deleteVendor(req: Request, res: Response) {
    try {
      await ProcurementService.deleteVendor(req.params.id);
      res.json({ message: 'Vendor deleted' });
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  // --- Purchase Order (Procurement Order) Management ---
  static async createPO(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      // Without a branch named, HQ's order follows its vendor (createPurchaseOrder checks the two agree).
      const franchiseId = isSuperAdmin(user) && !req.body.franchiseId && (await branchOfVendor(req.body.vendorId))
        || await IsolationUtil.enforceFranchiseMatch(user, req.body.franchiseId);

      const po = await ProcurementService.createPurchaseOrder({ ...req.body, franchiseId }, actorFromUser(user));
      res.status(201).json(po);
    } catch (error: any) {
      console.error(`[ProcurementController] createPO Error:`, error);
      res.status(error.statusCode && error.statusCode < 500 ? error.statusCode : 400).json({ error: error.message });
    }
  }

  static async getPOs(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const pos = await ProcurementService.getPurchaseOrders(await vendorScope(user, req.query.franchiseId));
      res.json(pos);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getOne(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const po = await ProcurementService.getPurchaseOrderById(req.params.id);
      if (!po) return res.status(404).json({ error: 'Purchase Order not found' });
      if (user && user.role !== 'SUPER_ADMIN' && po.franchiseId && po.franchiseId !== user.franchiseId) {
        return res.status(403).json({ error: 'Forbidden: Access denied to this purchase order' });
      }
      res.json(po);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  /**
   * GRN: Receive Goods and Increase Inventory Stock
   * POST /api/purchase-orders/:id/receive
   */
  static async receiveGoods(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const po = await ProcurementService.getPurchaseOrderById(req.params.id);
      if (!po) return res.status(404).json({ error: 'Purchase Order not found' });
      if (user && user.role !== 'SUPER_ADMIN' && po.franchiseId && po.franchiseId !== user.franchiseId) {
        return res.status(403).json({ error: 'Forbidden: Access denied to receive this purchase order' });
      }

      const updatedPO = await ProcurementService.receiveGoods(req.params.id);
      res.status(200).json(updatedPO);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async updatePO(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const po = await ProcurementService.getPurchaseOrderById(req.params.id);
      if (!po) return res.status(404).json({ error: 'Purchase Order not found' });
      if (user && user.role !== 'SUPER_ADMIN' && po.franchiseId && po.franchiseId !== user.franchiseId) {
        return res.status(403).json({ error: 'Forbidden: Access denied to update this purchase order' });
      }

      const updatedPo = await ProcurementService.updatePO(req.params.id, req.body, actorFromUser(user));
      res.json(updatedPo);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async approvePO(req: Request, res: Response) {
    try {
      const po = await ProcurementService.approvePO(req.params.id, actorFromUser((req as any).user));
      res.json(po);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async updatePOStatus(req: Request, res: Response) {
    try {
      const { status } = req.body;
      const po = await ProcurementService.updatePOStatus(req.params.id, status, actorFromUser((req as any).user));
      res.json(po);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async cancelPO(req: Request, res: Response) {
    try {
      const po = await ProcurementService.cancelPO(req.params.id, {
        reason: req.body?.reason,
        actor: actorFromUser((req as any).user)
      });
      res.json(po);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async deletePO(req: Request, res: Response) {
    try {
      await ProcurementService.deletePO(req.params.id, actorFromUser((req as any).user));
      res.json({ message: 'Purchase Order deleted' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /**
   * Record advance payment against a PO
   * PATCH /api/purchase-orders/:id/advance
   */
  static async recordAdvance(req: Request, res: Response) {
    try {
      const { advancePaid, amount, accountId, paymentMode, reference } = req.body || {};
      const po = await ProcurementService.recordAdvancePayment(req.params.id, {
        amount: amount ?? advancePaid,
        accountId,
        paymentMode,
        reference,
        actor: actorFromUser((req as any).user)
      });
      res.json(po);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async shortClosePO(req: Request, res: Response) {
    try {
      const po = await ProcurementService.shortClosePO(req.params.id, {
        reason: req.body?.reason,
        actor: actorFromUser((req as any).user)
      });
      res.json(po);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /**
   * Apply available vendor credit balance to an existing PO (mark as paid from ledger)
   * POST /api/purchase-orders/:id/apply-advance
   */
  static async applyAdvance(req: Request, res: Response) {
    try {
      const po = await ProcurementService.applyAdvanceToPO(req.params.id, actorFromUser((req as any).user));
      res.json(po);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async linkMaterial(req: Request, res: Response) {
    try {
      const { vendorId, materialId, price, quantity } = req.body;
      const link = await ProcurementService.linkMaterialToVendor(vendorId, materialId, price, quantity);
      res.json(link);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getVendorReturnableMaterials(req: Request, res: Response) {
    try {
      const materials = await ProcurementService.getVendorReturnableMaterials(req.params.id);
      res.json(materials);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getVendorSummary(req: Request, res: Response) {
    try {
      const summary = await ProcurementService.getVendorsSummary(await vendorScope((req as any).user, req.query.franchiseId));
      res.json(summary);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async filterVendors(req: Request, res: Response) {
    try {
      const { materialId, balanceType, minPrice, maxPrice } = req.query;
      const data = await ProcurementService.filterVendors({
        materialId,
        balanceType,
        minPrice,
        maxPrice
      }, await vendorScope((req as any).user, req.query.franchiseId));
      res.json(data);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  // --- Ledger Management ---
  static async getVendorLedger(req: Request, res: Response) {
    try {
      const data = await ProcurementService.getVendorLedger(req.params.id, req.query);
      res.json(data);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async recordPayment(req: Request, res: Response) {
    try {
      const data = await ProcurementService.recordPayment(req.params.id, req.body, actorFromUser((req as any).user));
      res.json(data);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  static async recordAdjustment(req: Request, res: Response) {
    try {
      const { amount, type, note } = req.body || {};
      const data = await ProcurementService.recordAdjustment(req.params.id, amount, type, note, actorFromUser((req as any).user));
      res.json(data);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getVendorAging(req: Request, res: Response) {
    try {
      const aging = await ProcurementService.getVendorAging(req.params.id);
      res.json(aging);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getNextPONumber(req: Request, res: Response) {
    try {
      const data = await ProcurementService.getNextPONumber();
      res.json(data);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getNextPaymentNumber(req: Request, res: Response) {
    try {
      const data = await ProcurementService.getNextPaymentNumber(req.query.date as string | undefined);
      res.json(data);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }
}
