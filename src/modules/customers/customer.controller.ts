import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { CustomerService } from './customer.service';
import { CRMService } from '../crm/crm.service';
import { IsolationUtil } from '../../utils/isolation.util';
import { FranchiseService } from '../franchise/franchise.service';

/**
 * White Label selects the price HQ bills a customer at, so only a Super Admin
 * sets it, and only on HQ's own customers. Returns the refusal, if any.
 */
async function whiteLabelError(user: any, franchiseId?: string | null): Promise<{ status: number; error: string } | null> {
  if (user?.role !== 'SUPER_ADMIN') return { status: 403, error: 'Only a Super Admin can change the White Label setting' };
  if (!franchiseId) return null;
  const hq = await FranchiseService.getHqFranchiseOrNull();
  return hq?.id === franchiseId ? null : { status: 400, error: 'White Label is only for HQ customers, not a branch customer' };
}

const DUPLICATE_PHONE = 'Another customer already uses this phone number or email.';

export class CustomerController {
  static async getAll(req: Request, res: Response) {
    try {
      const { search, all } = req.query;
      const user = (req as any).user;
      let franchiseId: string | undefined;
      let isHqScope = false;

      if (user?.role === 'SUPER_ADMIN') {
        if (req.query.franchiseId) {
          franchiseId = req.query.franchiseId as string;
          const hq = await FranchiseService.getHqFranchiseOrNull();
          if (hq && hq.id === franchiseId) {
            isHqScope = true;
          }
        } else if (all === 'true') {
          franchiseId = undefined; // global overview when explicitly asked
        } else {
          // Default Super Admin strictly to HQ customers
          const hq = await FranchiseService.getHqFranchiseOrNull();
          franchiseId = hq?.id || undefined;
          isHqScope = true;
        }
      } else {
        const { franchiseId: ownFranchiseId } = IsolationUtil.getFranchiseFilter(user);
        franchiseId = ownFranchiseId;
      }
      const customers = await CustomerService.getAll(search as string, franchiseId, isHqScope);
      res.json(customers);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getOne(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const { franchiseId: ownFranchiseId } = IsolationUtil.getFranchiseFilter(user);
      const customer = await CustomerService.getById(req.params.id, ownFranchiseId);
      if (!customer) return res.status(404).json({ error: 'Customer not found' });
      res.json(customer);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async create(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const data: any = {
        name: req.body.name,
        phone: req.body.phone || undefined,
        email: req.body.email || undefined,
        address: req.body.address || undefined,
        state: req.body.state || undefined,
        district: req.body.district || undefined,
        city: req.body.city || undefined,
        pincode: req.body.pincode || undefined,
        shippingAddress: req.body.shippingAddress || undefined,
        gstNumber: req.body.gstNumber || undefined,
        gstType: req.body.gstType || undefined,
        openingBalance: req.body.openingBalance !== undefined ? Number(req.body.openingBalance) : undefined,
        openingBalanceType: req.body.openingBalanceType || undefined,
        asOfDate: req.body.asOfDate || undefined,
        creditLimit: req.body.creditLimit !== undefined ? (req.body.creditLimit === null ? null : Number(req.body.creditLimit)) : undefined,
      };

      // SUPER_ADMIN may target any franchise (including HQ) via req.body.franchiseId;
      // FRANCHISE_ADMIN is always forced to their own franchise, ignoring the body.
      data.franchiseId = await IsolationUtil.enforceFranchiseMatch(user, req.body.franchiseId);

      if (req.body.isWhiteLabel === true) {
        const refused = await whiteLabelError(user, data.franchiseId);
        if (refused) return res.status(refused.status).json({ error: refused.error });
        data.isWhiteLabel = true;
      }

      const customer = await CustomerService.create(data);
      res.status(201).json(customer);
    } catch (error: any) {
      if (error?.code === 'P2002') return res.status(409).json({ error: DUPLICATE_PHONE });
      res.status(500).json({ error: error.message });
    }
  }

  static async update(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const { franchiseId: ownFranchiseId } = IsolationUtil.getFranchiseFilter(user);
      const data: any = {};
      if (req.body.name !== undefined) data.name = req.body.name;
      if (req.body.phone !== undefined) data.phone = req.body.phone || null;
      if (req.body.email !== undefined) data.email = req.body.email || null;
      if (req.body.address !== undefined) data.address = req.body.address || null;
      if (req.body.state !== undefined) data.state = req.body.state || null;
      if (req.body.district !== undefined) data.district = req.body.district || null;
      if (req.body.city !== undefined) data.city = req.body.city || null;
      if (req.body.pincode !== undefined) data.pincode = req.body.pincode || null;
      if (req.body.shippingAddress !== undefined) data.shippingAddress = req.body.shippingAddress || null;
      if (req.body.gstNumber !== undefined) data.gstNumber = req.body.gstNumber || null;
      if (req.body.gstType !== undefined) data.gstType = req.body.gstType || null;
      if (req.body.openingBalance !== undefined) data.openingBalance = Number(req.body.openingBalance) || 0;
      if (req.body.openingBalanceType !== undefined) data.openingBalanceType = req.body.openingBalanceType || null;
      if (req.body.asOfDate !== undefined) data.asOfDate = req.body.asOfDate || null;
      if (req.body.creditLimit !== undefined) data.creditLimit = req.body.creditLimit === null ? null : Number(req.body.creditLimit);

      if (req.body.isWhiteLabel !== undefined) {
        const isWhiteLabel = req.body.isWhiteLabel === true;
        const current = await prisma.customer.findUnique({ where: { id: req.params.id }, select: { isWhiteLabel: true, franchiseId: true } });
        if (current && current.isWhiteLabel !== isWhiteLabel) {
          const refused = await whiteLabelError(user, isWhiteLabel ? current.franchiseId : null);
          if (refused) return res.status(refused.status).json({ error: refused.error });
          data.isWhiteLabel = isWhiteLabel;
        }
      }

      const customer = await CustomerService.update(req.params.id, data, ownFranchiseId);
      res.json(customer);
    } catch (error: any) {
      if (error?.code === 'P2002') return res.status(409).json({ error: DUPLICATE_PHONE });
      const status = error.message === 'Customer not found' ? 404 : 500;
      res.status(status).json({ error: error.message });
    }
  }

  static async delete(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const { franchiseId: ownFranchiseId } = IsolationUtil.getFranchiseFilter(user);
      await CustomerService.delete(req.params.id, ownFranchiseId);
      res.json({ success: true });
    } catch (error: any) {
      if (error?.code === 'P2002') return res.status(409).json({ error: DUPLICATE_PHONE });
      const status = error.message === 'Customer not found' ? 404 : 500;
      res.status(status).json({ error: error.message });
    }
  }

  static async getLedgerSummary(req: Request, res: Response) {
    try {
      const { franchiseId } = req.query;
      const summary = await CustomerService.getLedgerSummary(franchiseId as string);
      res.json(summary);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getHistory(req: Request, res: Response) {
    try {
      const history = await CRMService.getCustomerSummary(req.params.id);
      res.json(history);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getItemHistory(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const { franchiseId: ownFranchiseId } = IsolationUtil.getFranchiseFilter(user);
      const franchiseId = user?.role === 'SUPER_ADMIN'
        ? (req.query.franchiseId as string | undefined)
        : ownFranchiseId;
      const history = await CustomerService.getItemHistory(req.params.id, franchiseId);
      res.json(history);
    } catch (error: any) {
      if (error?.code === 'P2002') return res.status(409).json({ error: DUPLICATE_PHONE });
      const status = error.message === 'Customer not found' ? 404 : 500;
      res.status(status).json({ error: error.message });
    }
  }

}
