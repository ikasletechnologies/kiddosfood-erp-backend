import { Request, Response } from 'express';
import { actorFromUser } from '../../lib/audit-log';
import { vendorScope } from '../procurement/purchase-scope';
import { PurchaseService } from './purchase.service';

export class PurchaseController {
  // ─── RFQ ─────────────────────────────────────────────────────────────────────

  static async getRFQs(req: Request, res: Response) {
    try {
      const rfqs = await PurchaseService.getRFQs({
        status: req.query.status as string,
        search: req.query.search as string
      });
      res.json(rfqs);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getRFQ(req: Request, res: Response) {
    try {
      const rfq = await PurchaseService.getRFQById(req.params.id);
      if (!rfq) return res.status(404).json({ error: 'RFQ not found' });
      res.json(rfq);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async createRFQ(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const rfq = await PurchaseService.createRFQ({ ...req.body, createdBy });
      res.status(201).json(rfq);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async addVendorQuotation(req: Request, res: Response) {
    try {
      const quote = await PurchaseService.addVendorQuotation(req.params.id, req.body);
      res.status(201).json(quote);
    } catch (error) {
      res.status((error as any).statusCode || 500).json({ error: (error as Error).message });
    }
  }

  static async updateRFQ(req: Request, res: Response) {
    try {
      const rfq = await PurchaseService.updateRFQ(req.params.id, req.body);
      res.json(rfq);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async convertQuotationToPO(req: Request, res: Response) {
    try {
      const po = await PurchaseService.convertQuotationToPO(req.params.id);
      res.status(201).json(po);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  // ─── Purchase Returns ────────────────────────────────────────────────────────

  static async getPurchaseReturns(req: Request, res: Response) {
    try {
      const returns = await PurchaseService.getPurchaseReturns({
        vendorId: req.query.vendorId as string,
        status: req.query.status as string,
        search: req.query.search as string,
        procurementOrderId: req.query.procurementOrderId as string,
        id: req.query.id as string
      }, await vendorScope((req as any).user, req.query.franchiseId));
      res.json(returns);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async createPurchaseReturn(req: Request, res: Response) {
    try {
      const ret = await PurchaseService.createPurchaseReturn(req.body, actorFromUser((req as any).user));
      res.status(201).json(ret);
    } catch (error) {
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message });
    }
  }

  static async updatePurchaseReturn(req: Request, res: Response) {
    try {
      const { status, reason, dispatchedAt, dispatchReference, vendorAcknowledgedAt, creditNoteRef } = req.body || {};
      const ret = await PurchaseService.updatePurchaseReturn(req.params.id, { status, reason, dispatchedAt, dispatchReference, vendorAcknowledgedAt, creditNoteRef }, actorFromUser((req as any).user));
      res.json(ret);
    } catch (error) {
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message });
    }
  }

  // ─── Purchase Requisition ────────────────────────────────────────────────────

  static async createRequisition(req: Request, res: Response) {
    try {
      const req_ = await PurchaseService.createRequisition(req.body);
      res.status(201).json(req_);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
}
