import { Request, Response } from 'express';
import prisma from '../../lib/prisma';
import { SalesService, SalesWorkflowError } from './sales.service';
import { AppError } from '../../middleware/error.middleware';
import { HQ_OWNER, isSuperAdmin, ownerKeyOf } from '../../utils/ownership.util';
import { documentScope } from '../../middleware/branch-scope.middleware';
import { actorFromUser } from '../../lib/audit-log';

/** The franchise a login sells as: always its own for a branch; HQ chooses (default: HQ). */
const sellerOf = (req: Request): string | undefined => {
  const user = (req as any).user;
  return isSuperAdmin(user) ? (req.body?.franchiseId || undefined) : (user?.franchiseId || '__UNASSIGNED__');
};

export class SalesController {
  // ─── Quotations ──────────────────────────────────────────────────────────────

  static async getQuotations(req: Request, res: Response) {
    try {
      const quotations = await SalesService.getQuotations({
        scope: await documentScope((req as any).user),
        status: req.query.status as string,
        customerId: req.query.customerId as string,
        search: req.query.search as string,
        fromDate: (req.query.fromDate || req.query.startDate) as string,
        toDate: (req.query.toDate || req.query.endDate) as string,
      });
      res.json(quotations);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getQuotation(req: Request, res: Response) {
    try {
      const quotation = await SalesService.getQuotationById(req.params.id);
      if (!quotation) return res.status(404).json({ error: 'Quotation not found' });
      res.json(quotation);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async createQuotation(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      if (user?.role === 'FRANCHISE_ADMIN' && req.body.partyType === 'FRANCHISE') {
        return res.status(400).json({ error: 'Franchise users can only create estimates for Customers and Dealers.' });
      }
      const createdBy = user?.userId;
      const quotation = await SalesService.createQuotation({ ...req.body, createdBy, sellerFranchiseId: sellerOf(req) });
      res.status(201).json(quotation);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async updateQuotation(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      if (user?.role === 'FRANCHISE_ADMIN' && req.body.partyType === 'FRANCHISE') {
        return res.status(400).json({ error: 'Franchise users can only create estimates for Customers and Dealers.' });
      }
      const quotation = await SalesService.updateQuotation(req.params.id, { ...req.body, sellerFranchiseId: sellerOf(req) });
      res.json(quotation);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async deleteQuotation(req: Request, res: Response) {
    try {
      await SalesService.deleteQuotation(req.params.id, actorFromUser((req as any).user));
      res.json({ message: 'Quotation deleted successfully' });
    } catch (error) {
      res.status((error as any).statusCode || 500).json({ error: (error as Error).message });
    }
  }

  static async convertQuotation(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const result = await SalesService.convertQuotationToSalesOrder(req.params.id, createdBy, req.body);
      res.status(201).json(result);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async convertQuotationToSalesOrder(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const result = await SalesService.convertQuotationToSalesOrder(req.params.id, createdBy, req.body);
      res.status(201).json(result);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async convertQuotationToSale(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const result = await SalesService.convertQuotationToSale(req.params.id, createdBy, { ...req.body, franchiseId: sellerOf(req) });
      res.status(201).json(result);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  // ─── Sales Orders ────────────────────────────────────────────────────────────

  static async getSalesOrders(req: Request, res: Response) {
    try {
      const orders = await SalesService.getSalesOrders({
        scope: await documentScope((req as any).user),
        status: req.query.status as string,
        customerId: req.query.customerId as string,
        search: req.query.search as string,
        startDate: req.query.startDate as string,
        endDate: req.query.endDate as string,
        datePreset: req.query.datePreset as string,
        dateFrom: req.query.dateFrom as string,
        dateTo: req.query.dateTo as string
      });
      res.json(orders);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getSalesOrder(req: Request, res: Response) {
    try {
      const order = await SalesService.getSalesOrderById(req.params.id);
      if (!order) return res.status(404).json({ error: 'Sales order not found' });
      res.json(order);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async createSalesOrder(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const order = await SalesService.createSalesOrder({ ...req.body, createdBy, sellerFranchiseId: sellerOf(req) });
      res.status(201).json(order);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async updateSalesOrder(req: Request, res: Response) {
    try {
      const order = await SalesService.updateSalesOrder(req.params.id, { ...req.body, sellerFranchiseId: sellerOf(req) });
      res.json(order);
    } catch (error) {
      // Invalid/repeated workflow transitions are client errors (409), not crashes.
      res.status(error instanceof SalesWorkflowError ? 409 : 500).json({ error: (error as Error).message });
    }
  }

  // Sales Order -> Proforma Invoice.
  static async convertSalesOrder(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const proforma = await SalesService.convertSalesOrderToProforma(req.params.id, createdBy);
      res.status(201).json(proforma);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  // Sales Order -> Sale Invoice (Tax Invoice).
  static async convertSalesOrderToSale(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const result = await SalesService.convertSalesOrderToSale(req.params.id, createdBy, { ...req.body, franchiseId: sellerOf(req) });
      res.status(201).json(result);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  // ─── Proforma Invoices ───────────────────────────────────────────────────────

  static async getProformaInvoices(req: Request, res: Response) {
    try {
      const proformas = await SalesService.getProformaInvoices({
        scope: await documentScope((req as any).user),
        status: req.query.status as string,
        customerId: req.query.customerId as string,
        search: req.query.search as string,
        fromDate: (req.query.fromDate || req.query.startDate) as string,
        toDate: (req.query.toDate || req.query.endDate) as string,
      });
      res.json(proformas);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getProformaInvoice(req: Request, res: Response) {
    try {
      const proforma = await SalesService.getProformaInvoiceById(req.params.id);
      if (!proforma) return res.status(404).json({ error: 'Proforma Invoice not found' });
      res.json(proforma);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  // Proforma Invoice -> Tax Invoice.
  static async convertProformaInvoice(req: Request, res: Response) {
    try {
      const createdBy = (req as any).user?.userId;
      const invoiceOrder = await SalesService.convertProformaToInvoice(req.params.id, createdBy, sellerOf(req));
      res.status(201).json(invoiceOrder);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async createProformaInvoice(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      if (user?.role === 'FRANCHISE_ADMIN' && req.body.partyType === 'FRANCHISE') {
        return res.status(400).json({ error: 'Franchise users can only create proforma invoices for Customers and Dealers.' });
      }
      const data = { ...req.body, createdBy: user?.userId, sellerFranchiseId: sellerOf(req) };
      const proforma = await SalesService.createProformaInvoice(data);
      res.status(201).json(proforma);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async updateProformaInvoice(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      if (user?.role === 'FRANCHISE_ADMIN' && req.body.partyType === 'FRANCHISE') {
        return res.status(400).json({ error: 'Franchise users can only create proforma invoices for Customers and Dealers.' });
      }
      const proforma = await SalesService.updateProformaInvoice(req.params.id, { ...req.body, sellerFranchiseId: sellerOf(req) });
      res.json(proforma);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async updateProformaStatus(req: Request, res: Response) {
    try {
      const { status } = req.body;
      if (!status) return res.status(400).json({ error: 'Status is required' });
      const proforma = await SalesService.updateProformaStatus(req.params.id, status);
      res.json(proforma);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async convertProformaToSalesOrder(req: Request, res: Response) {
    try {
      const result = await SalesService.convertProformaToSalesOrder(req.params.id, (req as any).user?.userId || 'system');
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  // ─── Return Orders ───────────────────────────────────────────────────────────

  static async getReturnOrders(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const isSuperAdmin = user?.role === 'SUPER_ADMIN';
      const returns = await SalesService.getReturnOrders({
        status: req.query.status as string,
        customerId: req.query.customerId as string,
        dealerId: req.query.dealerId as string,
        franchiseId: isSuperAdmin ? (req.query.franchiseId as string | undefined) : undefined,
        operatingFranchiseId: !isSuperAdmin ? user?.franchiseId : (req.query.operatingFranchiseId as string | undefined),
        source: req.query.source as any,
        search: req.query.search as string
      });
      res.json(returns);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async createReturnOrder(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const isSuperAdmin = user?.role === 'SUPER_ADMIN';

      if (!isSuperAdmin) {
        if (!user?.franchiseId) {
          return res.status(403).json({ error: 'Franchise context required to create return' });
        }
        if (!req.body.posOrderId) {
          return res.status(400).json({ error: 'A valid sales invoice reference (posOrderId) is required to create a return' });
        }

        const sourceOrder = await prisma.order.findUnique({
          where: { id: req.body.posOrderId },
          include: { customer: true }
        });

        if (!sourceOrder) {
          return res.status(404).json({ error: 'Sale invoice not found' });
        }

        if (sourceOrder.franchiseId !== user.franchiseId) {
          return res.status(403).json({ error: 'Access denied: Invoice does not belong to your franchise' });
        }

        if (sourceOrder.partyType === 'FRANCHISE') {
          return res.status(400).json({ error: 'Cannot create a sales return against an HQ procurement invoice' });
        }

        if (sourceOrder.status === 'CANCELLED') {
          return res.status(400).json({ error: 'Cannot create a return against a cancelled invoice' });
        }

        // Sanitize: remove any forged party/order IDs
        delete req.body.franchiseId;
        delete req.body.franchiseOrderId;
        delete req.body.salesOrderId;

        if (sourceOrder.partyType === 'DEALER') {
          req.body.dealerId = sourceOrder.partyId || req.body.dealerId;
        } else if (sourceOrder.partyType === 'CUSTOMER') {
          req.body.customerId = sourceOrder.customerId || req.body.customerId;
        }
      }

      // Preview runs the identical calculation (same scoping checks above)
      // and writes nothing; only reachable through POST /returns/preview.
      const preview = res.locals.returnPreview === true;
      const returnOrder = await SalesService.createReturnOrder({ ...req.body, preview });
      res.status(preview ? 200 : 201).json(returnOrder);
    } catch (error: any) {
      const msg = error?.message || 'Failed to create return order';
      const isBusinessError = /cannot return|maximum returnable|greater than zero|already returned|not found|integrity/i.test(msg);
      res.status(isBusinessError ? 400 : 500).json({ error: msg });
    }
  }

  static async previewReturnOrder(req: Request, res: Response) {
    res.locals.returnPreview = true;
    return SalesController.createReturnOrder(req, res);
  }

  static async updateReturnOrder(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const approverId = user?.userId;

      if (user?.role !== 'SUPER_ADMIN') {
        const existing = await prisma.returnOrder.findUnique({
          where: { id: req.params.id },
          include: { posOrder: true }
        });
        if (!existing) return res.status(404).json({ error: 'Return order not found' });
        if (existing.posOrder?.franchiseId !== user?.franchiseId) {
          return res.status(403).json({ error: 'Access denied: Return order does not belong to your franchise' });
        }
      }

      const returnOrder = await SalesService.updateReturnOrder(req.params.id, { ...req.body, approvedBy: approverId });
      res.json(returnOrder);
    } catch (error: any) {
      const msg = error?.message || 'Failed to update return order';
      res.status(400).json({ error: msg });
    }
  }

  // Phase 2: actually moves money/ledger/state for an approved return.
  // Only refundMethod/accountId/method are read from the body — amount/
  // rate/discount/gst are never accepted here; SalesService.recordRefund
  // reads the refund amount exclusively from the already-correct
  // ReturnOrder.refundAmount established at createReturnOrder time.
  static async refundReturnOrder(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const createdBy = user?.userId;

      if (user?.role !== 'SUPER_ADMIN') {
        const existing = await prisma.returnOrder.findUnique({
          where: { id: req.params.id },
          include: { posOrder: true }
        });
        if (!existing) return res.status(404).json({ error: 'Return order not found' });
        if (existing.posOrder?.franchiseId !== user?.franchiseId) {
          return res.status(403).json({ error: 'Access denied: Return order does not belong to your franchise' });
        }

        if (req.body?.accountId) {
          const account = await prisma.account.findUnique({ where: { id: req.body.accountId } });
          if (account && account.franchiseId !== user?.franchiseId) {
            return res.status(403).json({ error: 'Access denied: Account does not belong to your franchise' });
          }
        }
      }

      const result = await SalesService.recordRefund(req.params.id, {
        refundMethod: req.body?.refundMethod,
        accountId: req.body?.accountId,
        method: req.body?.method,
        createdBy
      });
      res.json(result);
    } catch (error: any) {
      const msg = error?.message || 'Failed to process refund';
      res.status(400).json({ error: msg });
    }
  }

  // ─── Delivery Challans ───────────────────────────────────────────────────────

  static async getDeliveryChallans(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      let franchiseId = req.query.franchiseId as string | undefined;
      if (user?.role !== 'SUPER_ADMIN') {
        franchiseId = user?.franchiseId || '__UNASSIGNED__';
      }
      const challans = await SalesService.getDeliveryChallans({
        customerId: req.query.customerId as string,
        status: req.query.status as string,
        search: req.query.search as string,
        franchiseId,
      });
      res.json(challans);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  // Prefill for "Create Delivery Challan" from a Sale Invoice (Order id).
  static async getIncomingChallans(req: Request, res: Response) {
    try {
      res.json(await SalesService.getIncomingChallans(SalesController.branchScope(req)));
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getDeliveryChallanPrefill(req: Request, res: Response) {
    try {
      const prefill = await SalesService.getDeliveryChallanPrefillFromInvoice(req.params.orderId, (req as any).user);
      res.json(prefill);
    } catch (error) {
      const msg = (error as Error).message;
      res.status(/not found/i.test(msg) ? 404 : /denied/i.test(msg) ? 403 : /cancelled/i.test(msg) ? 409 : 500).json({ error: msg });
    }
  }

  static async getDeliveryChallan(req: Request, res: Response) {
    try {
      await SalesController.assertChallanAccess(req, req.params.id, 'SENDER_OR_RECEIVER');
      const challan = await SalesService.getDeliveryChallanById(req.params.id);
      if (!challan) return res.status(404).json({ error: 'Delivery challan not found' });
      res.json(challan);
    } catch (error) {
      res.status(SalesController.dcErrorStatus(error)).json({ error: (error as Error).message });
    }
  }

  /**
   * Branch isolation for a challan named by id. The sending branch (a blank
   * source means HQ) may do anything with it; the receiving franchise may only
   * see it, confirm delivery and raise a return.
   */
  private static async assertChallanAccess(req: Request, challanId: string, access: 'SENDER' | 'SENDER_OR_RECEIVER') {
    const user = (req as any).user;
    if (isSuperAdmin(user)) return;
    const challan = await prisma.deliveryChallan.findUnique({ where: { id: challanId }, select: { sourceFranchiseId: true, franchiseId: true } });
    if (!challan) throw new AppError('Delivery challan not found', 404);
    if (user?.franchiseId) {
      const own = await ownerKeyOf(user.franchiseId);
      if (own === await ownerKeyOf(challan.sourceFranchiseId)) return;
      if (access === 'SENDER_OR_RECEIVER' && own !== HQ_OWNER && challan.franchiseId === user.franchiseId) return;
    }
    throw new AppError('Forbidden: this delivery challan belongs to a different franchise.', 403);
  }

  /** The branch a list is limited to; undefined means every branch (super admin). */
  private static branchScope(req: Request): string | undefined {
    const user = (req as any).user;
    return isSuperAdmin(user) ? undefined : user?.franchiseId || '__UNASSIGNED__';
  }

  private static dcErrorStatus(error: unknown): number {
    return (error as AppError).statusCode || (SalesController.isDcBusinessError((error as Error).message) ? 400 : 500);
  }

  // Business-rule rejections (dedup checks, stock/quantity guards, invalid
  // transitions) are client-fixable — 400, not 500 — so the frontend shows
  // the actual message instead of a generic failure toast.
  private static isDcBusinessError(message: string): boolean {
    return /Multiple stock lots|Selected lot is no longer|Stock changed|can only have one destination|not found|Cannot dispatch|Cannot return|Cannot change status|remains undispatched|Insufficient approved stock|Insufficient stock|Sale conversion blocked|Select at least one item|must be greater than zero|Dispatched .* already returned|hasn't dispatched yet|Only an IN_TRANSIT|Only draft delivery challans|cannot be deleted|Cannot edit a/i.test(message);
  }

  static async deleteDeliveryChallan(req: Request, res: Response) {
    try {
      await SalesController.assertChallanAccess(req, req.params.id, 'SENDER');
      res.json(await SalesService.deleteDeliveryChallan(req.params.id));
    } catch (error) {
      const message = (error as Error).message;
      res.status(SalesController.dcErrorStatus(error)).json({ error: message });
    }
  }

  static async createDeliveryChallan(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const userId = user?.userId || 'system';
      const payload = { ...req.body };
      if (user?.role !== 'SUPER_ADMIN') {
        // Enforce franchise isolation: branch users can ONLY dispatch from their own franchise
        if (!user?.franchiseId) throw new AppError('Your account has no franchise assigned, so it cannot create a delivery challan.', 403);
        payload.sourceFranchiseId = user.franchiseId;
        if (payload.sourceInvoiceId) {
          const invoice = await prisma.order.findUnique({ where: { id: payload.sourceInvoiceId }, select: { franchiseId: true } });
          if (invoice?.franchiseId !== user.franchiseId) throw new AppError('Forbidden: this invoice belongs to a different franchise.', 403);
        }
      }
      const challan = await SalesService.createDeliveryChallan(payload, userId);
      res.status(201).json(challan);
    } catch (error) {
      const message = (error as Error).message;
      res.status(SalesController.dcErrorStatus(error)).json({ error: message });
    }
  }

  static async updateDeliveryChallan(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.userId || 'system';
      await SalesController.assertChallanAccess(req, req.params.id, 'SENDER');
      const challan = await SalesService.updateDeliveryChallan(req.params.id, req.body, userId);
      res.json(challan);
    } catch (error) {
      const message = (error as Error).message;
      res.status(SalesController.dcErrorStatus(error)).json({ error: message });
    }
  }

  static async markDeliveryChallanDelivered(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.userId || 'system';
      await SalesController.assertChallanAccess(req, req.params.id, 'SENDER_OR_RECEIVER');
      const challan = await SalesService.markChallanDelivered(req.params.id, req.body, userId);
      res.json(challan);
    } catch (error) {
      const message = (error as Error).message;
      res.status(SalesController.dcErrorStatus(error)).json({ error: message });
    }
  }

  static async convertDeliveryChallanToSale(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.userId || 'system';
      await SalesController.assertChallanAccess(req, req.params.id, 'SENDER');
      const result = await SalesService.convertDeliveryChallanToSale(req.params.id, userId);
      res.json(result);
    } catch (error) {
      const message = (error as Error).message;
      res.status(SalesController.dcErrorStatus(error)).json({ error: message });
    }
  }

  static async getTransitStock(req: Request, res: Response) {
    try {
      res.json(await SalesService.getTransitStock(SalesController.branchScope(req)));
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getDispatchTracking(req: Request, res: Response) {
    try {
      res.json(await SalesService.getDispatchTracking({ status: req.query.status as string, franchiseId: SalesController.branchScope(req) }));
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getDeliveryChallanReturns(req: Request, res: Response) {
    try {
      res.json(await SalesService.getDeliveryChallanReturns({ challanId: req.query.challanId as string, franchiseId: SalesController.branchScope(req) }));
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async createDeliveryChallanReturn(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.userId || 'system';
      await SalesController.assertChallanAccess(req, req.body.challanId, 'SENDER_OR_RECEIVER');
      const ret = await SalesService.createDeliveryChallanReturn(req.body, userId);
      res.status(201).json(ret);
    } catch (error) {
      const message = (error as Error).message;
      res.status(SalesController.dcErrorStatus(error)).json({ error: message });
    }
  }

  static async receiveDeliveryChallanReturn(req: Request, res: Response) {
    try {
      const userId = (req as any).user?.userId || 'system';
      const pending = await prisma.deliveryChallanReturn.findUnique({ where: { id: req.params.id }, select: { challanId: true } });
      if (!pending) throw new AppError('Return not found.', 404);
      // Returned goods go back into the sender's stock, so the sender receives them.
      await SalesController.assertChallanAccess(req, pending.challanId, 'SENDER');
      const ret = await SalesService.receiveDeliveryChallanReturn(req.params.id, req.body.itemConditions || [], userId);
      res.json(ret);
    } catch (error) {
      const message = (error as Error).message;
      res.status(SalesController.dcErrorStatus(error)).json({ error: message });
    }
  }

  // ─── Analytics ───────────────────────────────────────────────────────────────

  static async getAnalytics(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      const analytics = await SalesService.getSalesAnalytics({
        scope: await documentScope(user),
        branchId: user?.role === 'SUPER_ADMIN' ? undefined : user?.franchiseId || '__UNASSIGNED__',
        dateFrom: req.query.dateFrom as string,
        dateTo: req.query.dateTo as string
      });
      res.json(analytics);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
}
