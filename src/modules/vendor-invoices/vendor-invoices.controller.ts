import { Request, Response } from 'express';
import { vendorScope } from '../procurement/purchase-scope';
import { VendorInvoiceService } from './vendor-invoices.service';
import { actorFromUser } from '../../lib/audit-log';

export class VendorInvoiceController {
  static async getAll(req: Request, res: Response) {
    try {
      const data = await VendorInvoiceService.getAll(req.query as unknown as { vendorId?: string; status?: string }, await vendorScope((req as any).user, req.query.franchiseId));
      res.json(data);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async create(req: Request, res: Response) {
    try {
      const invoice = await VendorInvoiceService.create(req.body, actorFromUser((req as any).user));
      res.status(201).json(invoice);
    } catch (error) {
      const code = (error as any).code === 'POSSIBLE_DUPLICATE_BILL' ? { code: 'POSSIBLE_DUPLICATE_BILL' } : {};
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message, ...code });
    }
  }

  static async match(req: Request, res: Response) {
    try {
      const invoice = await VendorInvoiceService.match(req.params.id, actorFromUser((req as any).user));
      res.json(invoice);
    } catch (error) {
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message });
    }
  }

  static async approve(req: Request, res: Response) {
    try {
      const invoice = await VendorInvoiceService.approve(req.params.id, actorFromUser((req as any).user));
      res.json(invoice);
    } catch (error) {
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message });
    }
  }
}
