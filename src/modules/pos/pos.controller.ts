import { Request, Response } from 'express';
import { POSService } from './pos.service';
import prisma from '../../lib/prisma';
import { IsolationUtil } from '../../utils/isolation.util';
import { FranchiseService } from '../franchise/franchise.service';

// Resolves a request's franchise context to HQ when the caller didn't supply
// one (e.g. a Super Admin with no franchise filter selected). Replaces the
// old `|| 'hq-001'` literal, which silently referenced a franchise id that
// may not exist in this database at all.
async function resolveFranchiseIdOrHq(franchiseId?: string | null): Promise<string> {
  if (franchiseId) return franchiseId;
  const hq = await FranchiseService.getHqFranchiseOrNull();
  if (hq) return hq.id;
  const first = await prisma.franchise.findFirst();
  if (!first) throw new Error('No franchises found in the system. Please create one first.');
  return first.id;
}

export class POSController {
  /**
   * POS Checkout — frontend sends recipeId or productId in items.
   * We resolve recipeId → productId automatically.
   */
  static async checkout(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const {
        franchiseId: bodyFranchiseId,
        customerId,
        customerName,
        items,
        subtotal,
        taxAmount,
        discountAmount,
        totalAmount,
        paymentMode
      } = req.body;

      const franchiseId = await IsolationUtil.enforceFranchiseMatch(user, bodyFranchiseId);

      // Resolve recipeId → productId for each item
      const resolvedItems = await Promise.all(
        (items as any[]).map(async (item) => {
          if (item.productId) return item;

          const recipe = await prisma.recipe.findUnique({
            where: { id: item.recipeId },
            include: { product: true }
          });
          if (!recipe) throw new Error(`Recipe not found: ${item.recipeId}`);

          return {
            productId: recipe.productId!,
            quantity: item.quantity,
            price: item.price ?? recipe.product?.basePrice ?? 0
          };
        })
      );

      const order = await POSService.checkout({
        franchiseId: await resolveFranchiseIdOrHq(franchiseId),
        customerId,
        accountId: req.body.accountId,
        items: resolvedItems,
        subTotal: subtotal ?? totalAmount,
        taxAmount: taxAmount ?? 0,
        discountAmount: discountAmount ?? 0,
        totalAmount,
        paymentMode: paymentMode || 'CASH',
        // Required by POSService.checkout — a sale is never booked as paid
        // unless the collected amount is actually supplied.
        paidAmount: req.body.paidAmount,
        creditSale: req.body.creditSale
      });

      // Auto-add loyalty points: 1 point per ₹10 spent
      let cid = customerId;
      if (!cid && customerName) {
        const existing = await prisma.customer.findFirst({ where: { name: customerName, franchiseId } });
        cid = existing?.id;
      }
      if (cid && !/walk[-_ ]?in/i.test(cid)) {
        const pts = Math.floor(totalAmount / 10);
        if (pts > 0) {
          await prisma.customer.update({
            where: { id: cid },
            data: { loyaltyPoints: { increment: pts } }
          });
        }
      }

      res.status(201).json(order);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async getOrders(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseFilter = IsolationUtil.getFranchiseFilter(user);

      const filters: any = { ...franchiseFilter };
      if (req.query.franchiseId && user.role === 'SUPER_ADMIN') filters.franchiseId = req.query.franchiseId as string;
      if (req.query.status) filters.status = req.query.status as string;
      if (req.query.search) filters.search = req.query.search as string;
      if (req.query.invoiceNum) filters.invoiceNum = req.query.invoiceNum as string;
      if (user.role !== 'SUPER_ADMIN') {
        filters.partyType = { not: 'FRANCHISE' };
      }

      const orders = await POSService.getAllOrders(filters);
      res.json(orders);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getTodaySettlement(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseId = await IsolationUtil.enforceFranchiseMatch(user, req.query.franchiseId as string);
      const settlement = await POSService.getTodaySettlement(await resolveFranchiseIdOrHq(franchiseId));
      res.json(settlement);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getLatestSettlement(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseId = await IsolationUtil.enforceFranchiseMatch(user, req.query.franchiseId as string);
      const settlement = await POSService.getLatestSettlement(await resolveFranchiseIdOrHq(franchiseId));
      res.json(settlement);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  // Live (pre-close) Day Closing numbers — computed the same way closeDay
  // validates against, so what the cashier sees on screen is guaranteed to
  // be what settlement will check, not an independent client-side guess.
  static async getDailySummary(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseId = await IsolationUtil.enforceFranchiseMatch(user, req.query.franchiseId as string);
      const summary = await POSService.getDailySummary(await resolveFranchiseIdOrHq(franchiseId));
      res.json(summary);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async closeDay(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const franchiseId = await IsolationUtil.enforceFranchiseMatch(user, req.body.franchiseId);
      const settlement = await POSService.closeDay(await resolveFranchiseIdOrHq(franchiseId), user?.email || user?.userId, req.body.drawer);
      res.status(201).json(settlement);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  }
}
