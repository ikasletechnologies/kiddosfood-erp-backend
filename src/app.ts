import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import { InventoryController } from './modules/inventory/inventory.controller';
import { POSController } from './modules/pos/pos.controller';
import { ProductController } from './modules/product/product.controller';
import { AuthController } from './modules/auth/auth.controller';
import { authenticate, authorizeRole } from './middleware/rbac.middleware';
import { validate } from './middleware/validate.middleware';
import { loginSchema, registerSchema } from './modules/auth/auth.validation';
import { errorHandler } from './middleware/error.middleware';
import { requestLog } from './middleware/request-log.middleware';
import { DeliveryController } from './modules/delivery/delivery.controller';
import { FinanceController } from './modules/finance/finance.controller';
import { AnalyticsController } from './modules/analytics/analytics.controller';
import { ProductionController } from './modules/production/production.controller';
import { CartonController } from './modules/production/carton.controller';
import { RecallController } from './modules/production/recall.controller';
import { requireProductionFeature } from './modules/production/production.flags';
import { ProcurementController } from './modules/procurement/procurement.controller';
import { FranchiseController } from './modules/franchise/franchise.controller';
import { FranchiseService } from './modules/franchise/franchise.service';
import { NavController } from './modules/users/nav.controller';
import { SettingsController } from './modules/settings/settings.controller';
import { FinishedGoodsLowStockController } from './modules/settings/finished-goods-low-stock.controller';
import { AuditController } from './modules/audit/audit.controller';
import { OrderController } from './modules/pos/order.controller';
import { RecipeController } from './modules/recipes/recipe.controller';
import { RecipeImportController } from './modules/recipes/recipe-import.controller';
import { BulkImportController } from './modules/bulk-import/bulk-import.controller';
import { LogisticsController } from './modules/logistics/logistics.controller';
import { KDSController } from './modules/kds/kds.controller';
import { CustomerController } from './modules/customers/customer.controller';
import { LoyaltyController } from './modules/loyalty/loyalty.controller';
import { WasteController } from './modules/waste/waste.controller';
import { CRMController } from './modules/crm/crm.controller';
import { EmployeeController } from './modules/employee/employee.controller';
import { PayrollController } from './modules/payroll/payroll.controller';
import { SalesController } from './modules/sales/sales.controller';
import { ProfitabilityController } from './modules/sales/profitability.controller';
import { LotPricingController } from './modules/sales/lot-pricing.controller';
import { PurchaseController } from './modules/purchase/purchase.controller';
import { RawMaterialsController } from './modules/inventory/raw-materials.controller';
import { UserController } from './modules/users/user.controller';
import { GRNController } from './modules/grn/grn.controller';
import { VendorInvoiceController } from './modules/vendor-invoices/vendor-invoices.controller';
import { FranchiseOrderController } from './modules/franchise/franchise-order.controller';
import { HqReceiptService } from './modules/franchise/hq-receipt.service';
import { GSTInvoiceService } from './modules/finance/gst-invoice.service';
import { AccountController } from './modules/finance/account.controller';
import { ChequeController } from './modules/finance/cheque.controller';
import { DashboardController } from './modules/dashboard/dashboard.controller';
import { PurchaseRequestController } from './modules/purchase-requests/purchase-request.controller';
import { GstController } from './modules/gst/gst.controller';
import DealerRoutes from './modules/dealers';
import BusinessPartnerRoutes from './modules/business-partners';
import { DraftsController } from './modules/drafts/drafts.controller';
import { WorkflowApprovalsController } from './modules/workflow-approvals/workflow-approvals.controller';
import WarehouseRoutes from './modules/warehouse/warehouse.routes';
import SetupRoutes from './modules/setup/setup.routes';
import AlertRoutes from './modules/alerts/alert.routes';
import ShippingRoutes from './modules/shipping/shipping.routes';
import { webhook as shippingWebhook } from './modules/shipping/webhook';
import OnlinePaymentRoutes, { razorpayWebhook } from './modules/razorpay/razorpay.routes';
import EWayBillRoutes from './modules/eway-bill/ewaybill.routes';
import AttachmentRoutes from './modules/attachments/attachment.routes';
import ChatRoutes from './modules/chat/chat.routes';
import OnlineOrderRoutes, { storeEvents } from './modules/online-store/online-store.routes';
import FranchiseDocumentRoutes from './modules/franchise/franchise-document.routes';
import {documentJsonLimit} from './modules/franchise/franchise-document.validation';
import bcrypt from 'bcryptjs';
import prisma from './lib/prisma';
import { limitFailures } from './middleware/attempt-limit.middleware';
import { allowedOrigins } from './lib/allowed-origins';
import { InvoiceEditService } from './modules/sales/invoice-edit.service';
import { fromBody, ownFranchiseOnly, ownParty, ownPurchaseRefs, owns, reportBranch } from './middleware/branch-scope.middleware';

console.log('📦 BACKEND APP INITIALIZING...');

const app: Express = express();

app.use(cors(allowedOrigins.length ? { origin: allowedOrigins } : undefined));
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
// Attachment uploads carry the file base64-encoded (≤5 MB file ≈ 6.7 MB of
// JSON), above the 100 kb default. Parsed here first with a larger limit;
// the global parser below then sees an already-parsed body and skips it.
app.use('/api/attachments', express.json({ limit: '8mb' }));
app.use('/api/franchise', express.json({limit:Math.max(8*1024*1024,documentJsonLimit)}));
// Word recipe import: a .docx of up to 10 MB, base64-encoded.
app.use('/api/recipe-imports', express.json({ limit: '15mb' }));
app.use('/api/bulk-import', express.json({ limit: '2mb' }));
// The signature on a store message covers the exact bytes sent.
app.use('/api/store', express.json({ limit: '1mb', verify: (req, _res, buf) => { (req as any).rawBody = buf.toString('utf8'); } }));
app.post('/api/courier/updates', express.json({ limit: '1mb' }), shippingWebhook);
app.post(['/api/razorpay/webhook', '/api/razorpay/webhook/:franchiseId'], express.raw({ type: '*/*', limit: '1mb' }), razorpayWebhook);
app.use(express.json());

app.use(requestLog);

// Root Route
app.get('/', (_req: Request, res: Response) => {
  res.json({
    status: 'online',
    name: 'Kiddos Food ERP Backend API',
    message: 'Backend server is running successfully.',
    healthCheck: '/health',
    frontendUrl: 'http://localhost:3000'
  });
});

// Health check. Previously also carried a `?seed=true` branch that
// unauthenticated-ly auto-created an HQ franchise and a "Central Warehouse"
// (unlinked to any franchise) — exactly the silent-auto-creation pattern
// the setup wizard exists to eliminate, reachable by anyone who hit this
// URL, including uptime/health-check pingers. HQ and its warehouse are now
// only ever created through the explicit setup wizard (see src/modules/setup).
app.get('/health', async (_req: Request, res: Response) => {
  res.json({ status: 'ok', message: 'Food ERP API is running' });
});

// Online store
app.use('/api/store', storeEvents);
app.use('/api/online-orders', OnlineOrderRoutes);
app.use('/api/online-payments', OnlinePaymentRoutes);

// Warehouse Management
app.get('/api/warehouses/next-code', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.getNextWarehouseCode);
app.get('/api/warehouses', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.getWarehouses);
app.post('/api/warehouses', (req, res, next) => { console.log('🎯 WAREHOUSE POST ROUTE HIT'); next(); }, authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.createWarehouse);
app.get('/api/warehouses/:id/stock', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('warehouse'), InventoryController.getWarehouseStock);
app.patch('/api/warehouses/:id', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.updateWarehouse);
app.delete('/api/warehouses/:id', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.deleteWarehouse);

// Auth Routes (Production Flow)
// Audit C-01: there is no public self-registration. Accounts are created only
// by an authenticated SUPER_ADMIN (same as POST /api/users); the role in the
// body is honoured only for that caller.
app.post('/api/auth/register', authenticate, authorizeRole(['SUPER_ADMIN']), validate(registerSchema), AuthController.register);
app.post('/api/auth/login', validate(loginSchema), limitFailures('login', req => String(req.body.identifier).trim().toLowerCase()), AuthController.login);
app.post('/api/auth/refresh', AuthController.refresh);
app.post('/api/auth/logout', AuthController.logout);
app.get('/api/me', authenticate, UserController.getMe);
app.get('/api/me/navigation', authenticate, NavController.getNavigation);
app.patch('/api/me/password', authenticate, UserController.changeOwnPassword);
app.patch('/api/me/update', authenticate, UserController.updateMe);
// Profile update route registered correctly.

// Dashboard Metrics

// API Routes (Protected)
// Admin & Manager: User Management
app.get('/api/users', authenticate, authorizeRole(['SUPER_ADMIN']), UserController.getAll);
app.get('/api/users/:id', authenticate, authorizeRole(['SUPER_ADMIN']), UserController.getOne);
app.post('/api/users', authenticate, authorizeRole(['SUPER_ADMIN']), UserController.create);
app.patch('/api/users/:id', authenticate, authorizeRole(['SUPER_ADMIN']), UserController.update);
app.delete('/api/users/:id', authenticate, authorizeRole(['SUPER_ADMIN']), UserController.delete);

// Approval Workflows (Purchase / Production / Expense gatekeeper flows) —
// every stage is handled by a Franchise Admin (scoped to their own
// franchise) or a Super Admin; there's no separate department-role gate.
app.get('/api/workflow-approvals', authenticate, WorkflowApprovalsController.getAll);
app.get('/api/workflow-approvals/:id', authenticate, WorkflowApprovalsController.getOne);
app.post('/api/workflow-approvals', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), WorkflowApprovalsController.create);
app.post('/api/workflow-approvals/:id/approve', authenticate, WorkflowApprovalsController.approve);

// Other Business Modules
// Inventory & Stock Management
app.get('/api/inventory', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.getInventory);
// Semi-Finished Goods is a read projection of the same lots Packaging consumes.
app.get('/api/inventory/semi-finished', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try { const { SemiFinishedService } = await import('./modules/inventory/semi-finished.service'); res.json(await SemiFinishedService.list(req.query as any, (req as any).user)); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.get('/api/inventory/semi-finished/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try { const { SemiFinishedService } = await import('./modules/inventory/semi-finished.service'); const result = await SemiFinishedService.list({ lotId: req.params.id }, (req as any).user); if (!result.rows.length) return res.status(404).json({ error: 'Bulk lot not found' }); res.json(result.rows[0]); }
  catch (e: any) { res.status(500).json({ error: e.message }); }
});
// Expiry Tracking: lot-wise expiry, ?view=FINISHED|RAW (branch-scoped server-side)
app.get('/api/inventory/expiry-tracking', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try {
    const { ExpiryTrackingService } = await import('./modules/inventory/expiry-tracking.service');
    res.json(await ExpiryTrackingService.list(req.query as any, (req as any).user));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.get('/api/inventory/raw-materials/summary', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.getRawMaterialStockSummary);
app.get('/api/inventory/raw-materials/consumption', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.getRawMaterialConsumption);
app.get('/api/inventory/raw-materials/ledger', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.getRawMaterialLedger);
app.get('/api/inventory/items/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.getItem);
app.post('/api/inventory/items', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.createItem);
app.post('/api/inventory/stock-in', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.stockIn);
app.post('/api/inventory/stock-out', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.stockOut);
app.post('/api/inventory/adjustment', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.adjustment);
app.get('/api/inventory/reconciliation', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.getReconciliationSheet);
app.post('/api/inventory/reconciliation', authenticate, authorizeRole(['SUPER_ADMIN']), InventoryController.submitReconciliation);
app.get('/api/inventory/movements', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.getMovements);

// Raw Materials (Phase 3 requested endpoints)
app.get('/api/raw-materials', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), RawMaterialsController.getAll);
app.get('/api/raw-materials/:id/lots', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('material'), RawMaterialsController.getLots);
app.get('/api/raw-materials/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('material'), RawMaterialsController.getById);
app.post('/api/raw-materials', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), RawMaterialsController.create);
app.patch('/api/raw-materials/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('material'), RawMaterialsController.update);
app.delete('/api/raw-materials/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('material'), RawMaterialsController.delete);
app.patch('/api/raw-materials/:id/deactivate', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('material'), RawMaterialsController.deactivate);
app.patch('/api/raw-materials/:id/activate', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('material'), RawMaterialsController.activate);

// POS & Orders - Multi-Step Strict POS Flow
app.post('/api/orders', authenticate, authorizeRole(['FRANCHISE_ADMIN']), OrderController.createOrder);
app.post('/api/orders/:id/items', authenticate, authorizeRole(['FRANCHISE_ADMIN']), OrderController.addItems);
app.patch('/api/orders/:id/status', authenticate, authorizeRole(['FRANCHISE_ADMIN']), OrderController.updateStatus);
app.post('/api/orders/:id/pay', authenticate, authorizeRole(['FRANCHISE_ADMIN']), OrderController.addPayment);
app.post('/api/orders/checkout', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownParty, OrderController.checkout); // Legacy compatibility fallback

// Queries
app.get('/api/orders', authenticate, authorizeRole(['FRANCHISE_ADMIN']), OrderController.getAll);
app.get('/api/orders/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), OrderController.getOne);
app.get('/api/invoices/:orderId', authenticate, authorizeRole(['FRANCHISE_ADMIN']), OrderController.getInvoice);

// Products & Recipes (HQ Controlled)
app.get('/api/products', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProductController.getAll);
app.post('/api/products', authenticate, authorizeRole(['SUPER_ADMIN']), ProductController.create);
app.post('/api/products/bulk-import', authenticate, authorizeRole(['SUPER_ADMIN']), ProductController.bulkImport);
app.post('/api/products/link', authenticate, authorizeRole(['SUPER_ADMIN']), ProductController.linkExistingProduct);
app.get('/api/products/gst-details', authenticate, authorizeRole(['SUPER_ADMIN']), ProductController.getGstDetails);
app.put('/api/products/gst-details', authenticate, authorizeRole(['SUPER_ADMIN']), ProductController.saveGstDetails);
app.get('/api/products/bulk-names', authenticate, ProductController.getBulkProducts);
app.get('/api/products/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProductController.getOne);
app.patch('/api/products/:id', authenticate, authorizeRole(['SUPER_ADMIN']), ProductController.update);
app.delete('/api/products/:id', authenticate, authorizeRole(['SUPER_ADMIN']), ProductController.delete);

app.get('/api/recipes', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.getAll);
app.post('/api/recipes', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.upsert);
app.get('/api/recipe-categories', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.getCategories);
app.post('/api/recipe-categories', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.createCategory);
app.get('/api/recipes/:id', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.getOne);
app.delete('/api/recipes/:id', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.delete);
app.get('/api/recipes/product/:productId', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.getByProduct);
app.post('/api/recipes/:id/cost', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.calculateCost);
app.get('/api/recipes/:id/formulations', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.getFormulations);
app.post('/api/recipes/:id/formulations', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.saveFormulation);
app.post('/api/recipes/:id/products', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeController.linkProducts);
// Excel/CSV import; `dryRun` (the default) only checks the file.
app.post('/api/bulk-import/sales-invoices', authenticate, authorizeRole(['SUPER_ADMIN']), BulkImportController.salesInvoices);
app.post('/api/bulk-import/recipes', authenticate, authorizeRole(['SUPER_ADMIN']), BulkImportController.recipes);
// Word recipe import (review before anything is saved).
app.get('/api/recipe-imports', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeImportController.list);
app.post('/api/recipe-imports', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeImportController.upload);
app.get('/api/recipe-imports/:id', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeImportController.review);
app.post('/api/recipe-imports/:id/recipes/:key/confirm', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeImportController.confirm);
app.post('/api/recipe-imports/:id/recipes/:key/skip', authenticate, authorizeRole(['SUPER_ADMIN']), RecipeImportController.skip);

// Production Workflow — HQ only. A branch never produces: its finished stock
// comes from HQ against a product request / order.
app.get('/api/production/history', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getHistory);
app.get('/api/production/cartons', authenticate, authorizeRole(['SUPER_ADMIN']), CartonController.getAll);
app.post('/api/production/cartons', authenticate, authorizeRole(['SUPER_ADMIN']), CartonController.create);
app.post('/api/production/batch', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.startBatch);
app.post('/api/production/plan/preview', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.previewPlan);
app.post('/api/production/plan/start', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.startPlanned);
app.post('/api/production/:id/stop', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.stopBatch);
app.patch('/api/production/:id/stage', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.advanceStage);
app.get('/api/production/:id/stage-history', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getStageHistory);
app.get('/api/production/completion-settings', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getCompletionSettings);
app.get('/api/production/lot-options', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getLotOptions);
app.get('/api/production/costing-settings', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getCostingSettings);
app.put('/api/production/costing-settings/default-expenses', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.setDefaultRecipeExpenses);
app.get('/api/production/batches/:id/cost-summary', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getBatchCostSummary);
app.post('/api/production/batches/:id/packaging-cost-preview', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.previewPackagingCost);
app.get('/api/production/packaging/sku-check', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.checkPackagingSku);
app.post('/api/production/:id/approve', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.approveBatch);
// Also the lot/expiry list of a branch's own received stock, so branches may read it.
app.get('/api/production/batches', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try {
    const { ProductionService } = await import('./modules/production/production.service');
    const user = (req as any).user;
    const targetFranchiseId = user.role === 'SUPER_ADMIN'
      ? (req.query.franchiseId as string || undefined)
      : user.franchiseId;
    const batches = await ProductionService.getProductBatches(
      req.query.productId as string | undefined,
      targetFranchiseId
    );
    // How it was produced (recipe, materials, cost) stays with HQ.
    res.json(user.role === 'SUPER_ADMIN' ? batches : batches.map(({ production, ...b }: any) => ({ ...b, production: production ? { expiryDate: production.expiryDate } : null })));
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
app.get('/api/production/batches-all', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getAllBatches);
app.get('/api/production/batches-pending-qc', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getPendingQC);
app.post('/api/production/batches/:id/qc', authenticate, authorizeRole(['SUPER_ADMIN']), requireProductionFeature('qc'), ProductionController.inspectBatch);
app.post('/api/production/batches/:id/package', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.startPackaging);
// Simplified workflow: one-step Packaging & Confirmation, and release of legacy
// PENDING-QC batches to packaging while production QC is switched off.
app.post('/api/production/batches/:id/package-confirm', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.packageAndConfirm);
app.post('/api/production/batches/:id/release-to-packaging', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.releaseToPackaging);
app.post('/api/production/batches/:id/waste-balance', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.wasteBalance);
// Trigger restart
app.post('/api/production/packagings/:id/confirm', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.confirmPackaging);
app.post('/api/production/packagings/:id/cancel', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.cancelPackaging);
app.put('/api/production/packagings/:id/verify', authenticate, authorizeRole(['SUPER_ADMIN']), requireProductionFeature('labels'), ProductionController.savePackagingVerification);
app.get('/api/production/packagings', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getPackagings);
// Batch Recall — eligibility/state are shared source of truth for both the
// registry list and the inspector panel; mutation endpoints are transactional
// and idempotent (see recall.service.ts).
app.get('/api/production/batches/:id/recall/eligibility', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.getEligibility);
app.get('/api/production/batches/:id/recall', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.getState);
// Recall Details: batch, per-SKU quantities, locations, activity, audit trail.
app.get('/api/production/batches/:id/recall/details', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.getDetails);
// Decisions that change stock or end a recall are SUPER_ADMIN only.
app.post('/api/production/batches/:id/recall/dispose', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.dispose);
app.post('/api/production/batches/:id/recall/reconcile', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.reconcile);
// Only STARTING a recall is gated by the feature flag. Steps on a recall that
// is already in progress stay available so it can always be completed or
// cancelled — gating them could leave a batch blocked from sale indefinitely.
app.post('/api/production/batches/:id/recall/initiate', authenticate, authorizeRole(['SUPER_ADMIN']), requireProductionFeature('recall'), RecallController.initiate);
app.post('/api/production/batches/:id/recall/locate-distribution', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.locateDistribution);
app.post('/api/production/batches/:id/recall/block-sales', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.blockSales);
app.post('/api/production/batches/:id/recall/generate-report', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.generateReport);
app.post('/api/production/batches/:id/recall/collect-return', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.collectReturn);
app.post('/api/production/batches/:id/recall/complete', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.complete);
app.post('/api/production/batches/:id/recall/cancel', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.cancel);
app.get('/api/production/recalls', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.list);
app.get('/api/production/recalls/quarantine-summary', authenticate, authorizeRole(['SUPER_ADMIN']), RecallController.quarantineSummary);
app.get('/api/production/:id', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.getOne);
app.patch('/api/production/:id/status', authenticate, authorizeRole(['SUPER_ADMIN']), ProductionController.updateStatus);
// Logistics (Stock Requests & Transfers)
app.get('/api/logistics/requests', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LogisticsController.getRequests);
app.post('/api/logistics/requests', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LogisticsController.createRequest);
app.patch('/api/logistics/requests/:id/approve', authenticate, authorizeRole(['SUPER_ADMIN']), LogisticsController.approveRequest);

app.get('/api/logistics/transfers', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LogisticsController.getTransfers);
app.get('/api/logistics/transfers/in-transit', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LogisticsController.getInTransit);
app.post('/api/logistics/transfers', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LogisticsController.initiateTransfer);
app.patch('/api/logistics/transfers/:id/dispatch', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LogisticsController.dispatchTransfer);
app.patch('/api/logistics/transfers/:id/complete', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LogisticsController.completeTransfer);

// Delivery & Logistics
app.get('/api/delivery/active', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, DeliveryController.getActive);
app.post('/api/delivery/update', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('delivery', fromBody('id')), DeliveryController.update);
app.post('/api/delivery/verify', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('delivery', fromBody('id')), DeliveryController.verify);



// Financials & Reports
app.get('/api/finance/pl', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.getPL);
app.post('/api/finance/expense', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.addExpense);
app.get('/api/finance/invoices/outstanding', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getOutstandingInvoices);
app.get('/api/finance/invoices', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.getInvoices);
app.post('/api/finance/invoices', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownParty, FinanceController.createInvoice);
app.get('/api/finance/cash-flow', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getCashFlow);

// Drafts
app.get('/api/drafts', authenticate, DraftsController.getDrafts);
app.post('/api/drafts', authenticate, DraftsController.saveDraft);
app.delete('/api/drafts/:id', authenticate, DraftsController.deleteDraft);

// Accounting (New Frontend mapping)
app.get('/api/accounting/expenses', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.getExpenses);
app.get('/api/accounting/expenses/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('expense'), FinanceController.getExpenseDetails);
app.post('/api/accounting/expenses', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.addExpense);
app.post('/api/accounting/expenses/:id/payment', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.recordExpensePayment);
app.delete('/api/accounting/expenses/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.cancelExpense);
app.get('/api/accounting/payments', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.getPayments);
app.post('/api/accounting/payments', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.recordPayment);
app.post('/api/accounting/payments/:id/cancel', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.cancelPayment);
app.post('/api/accounting/transfers', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FinanceController.transferFunds);
app.get('/api/accounting/ledger-summary', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, FinanceController.getLedgerSummary);

// Accounts management
app.get('/api/accounts', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), AccountController.getAll);
app.get('/api/accounts/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('account'), AccountController.getById);
app.post('/api/accounts', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), AccountController.create);
app.patch('/api/accounts/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('account'), AccountController.update);
app.delete('/api/accounts/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('account'), AccountController.delete);

// Dashboard
app.get('/api/dashboard/summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), DashboardController.getSummary);

// Cheque Registry
app.get('/api/cheques', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ChequeController.findAll);
app.get('/api/cheques/stats', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ChequeController.getStats);
app.post('/api/cheques', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ChequeController.create);
app.patch('/api/cheques/:id/status', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('cheque'), ChequeController.updateStatus);

// Phase 5 & 7 Reports (Consolidated)
app.use('/api/reports', reportBranch);
app.get('/api/reports/sales', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSalesReport);
app.get('/api/reports/purchases', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getPurchasesReport);
app.get('/api/reports/daybook', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getDayBookReport);
app.get('/api/reports/transactions', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getTransactionsReport);
app.get('/api/reports/expenses', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getExpensesReport);
app.get('/api/reports/profit', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getPL);
app.get('/api/reports/invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getInvoices);
app.get('/api/reports/inventory-value', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getInventoryValue);
app.get('/api/reports/trial-balance', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getTrialBalance);
app.get('/api/reports/balance-sheet', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getBalanceSheet);
app.get('/api/reports/account-summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getAccountTransactionSummary);
app.get('/api/reports/bill-wise-profit', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getBillWiseProfit);
app.get('/api/reports/cash-flow', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getCashFlow);
app.get('/api/reports/party-statement', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getPartyStatement);
// Unified Party Statement (Customer / Dealer / Franchise / Vendor; one party, a type, or all).
app.get('/api/reports/party-ledger', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getPartyLedger);
app.get('/api/reports/party-profit-loss', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getPartyProfitLoss);
app.get('/api/reports/party-by-item', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getPartyReportByItem);
app.get('/api/reports/sale-purchase-by-party', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSalePurchaseByParty);
app.get('/api/reports/sale-purchase-by-party-group', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSalePurchaseByPartyGroup);
app.get('/api/reports/all-parties', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getAllPartiesReport);
app.get('/api/reports/party-invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getPartyInvoices);

// Root Level Category Reports
app.get('/api/reports/production', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getProductionReport);
app.get('/api/reports/inventory', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getInventoryValue);
app.get('/api/reports/inventory-ledger', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getInventoryLedgerReport);
app.get('/api/reports/franchise', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getFranchiseReport);

// Item/Stock Reports
app.get('/api/reports/item-by-party', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getItemByPartyReport);
app.get('/api/reports/item-profit-loss', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getItemProfitLossReport);
app.get('/api/reports/item-category-profit-loss', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getItemCategoryProfitLossReport);
app.get('/api/reports/low-stock-summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getLowStockSummaryReport);
app.get('/api/reports/stock-summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getStockSummaryReport);
app.get('/api/reports/item-discount', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getItemDiscountReport);
app.get('/api/reports/sale-purchase-by-category', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSalePurchaseByCategoryReport);
app.get('/api/reports/sale-purchase-by-item', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSalePurchaseByItemReport);
app.get('/api/reports/stock-by-category', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getStockByCategoryReport);
app.get('/api/reports/stock-summary-by-item', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getStockSummaryByItemReport);
app.get('/api/reports/stock-detail', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getStockDetailReport);
app.get('/api/reports/item-detail', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getItemDetailReport);
app.get('/api/reports/bank-statement', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getBankStatement);
app.get('/api/reports/discount-report', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getDiscountReport);

// Expense Reports
app.get('/api/reports/expense-category', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getExpenseCategoryReport);
app.get('/api/reports/expense-item', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getExpenseItemReport);

// Sale Order Reports
app.get('/api/reports/sale-orders', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSaleOrdersReport);
app.get('/api/reports/sale-order-items', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSaleOrderItemsReport);

// Loans
app.get('/api/reports/loans', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getLoans);
app.post('/api/reports/loans', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.addLoan);
app.get('/api/reports/loan-statement', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getLoanStatement);
app.post('/api/reports/loans/:id/transaction', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.addLoanTransaction);

// Tax Reports
app.get('/api/reports/gst-registrations', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getGstRegistrations);
app.get('/api/reports/gst', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getGstReport);
app.get('/api/reports/gstr1', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getGSTR1Report);
app.get('/api/reports/gstr2', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getGSTR2Report);
app.get('/api/reports/gstr3b', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getGSTR3BReport);
app.get('/api/reports/gstr9', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getGSTR9Report);
app.get('/api/reports/hsn-summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getHsnSummaryReport);
app.get('/api/reports/sac', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getSacReport);
app.get('/api/reports/gst-rate', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getGstRateReport);
app.get('/api/reports/form-27eq', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getForm27eq);
app.get('/api/reports/tcs-receivable', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getTcsReceivable);
app.get('/api/reports/tds-payable', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getTdsPayable);
app.get('/api/reports/tds-receivable', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getTdsReceivable);

// Phase 7 Analytics
app.get('/api/analytics/product-performance', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownFranchiseOnly, AnalyticsController.getProductPerformance);
app.get('/api/analytics/payment-distribution', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownFranchiseOnly, AnalyticsController.getPaymentDistribution);
app.get('/api/analytics/wastage-summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownFranchiseOnly, AnalyticsController.getWastageSummary);
app.get('/api/analytics/daily-sales', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownFranchiseOnly, AnalyticsController.getDailySalesSummary);

// GST Verification (proxies GSTVerify — API key stays server-side; results cached in gstinCache)
app.get('/api/gst/verify/:gstin', authenticate, GstController.verify);

// Procurement & Vendors
app.get('/api/vendors', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProcurementController.getAllVendors);
app.post('/api/vendors', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProcurementController.createVendor);
app.get('/api/vendors/summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProcurementController.getVendorSummary);
app.get('/api/vendors/filter', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProcurementController.filterVendors);
app.get('/api/vendors/next-payment-number', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProcurementController.getNextPaymentNumber);
app.get('/api/vendors/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), ProcurementController.getVendorById);
app.patch('/api/vendors/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), ProcurementController.updateVendor);
app.delete('/api/vendors/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), ProcurementController.deleteVendor);
app.post('/api/vendors/link-material', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor', fromBody('vendorId')), owns('material', fromBody('materialId')), ProcurementController.linkMaterial);
app.get('/api/vendors/:id/ledger', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), ProcurementController.getVendorLedger);
app.get('/api/vendors/:id/returnable-materials', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), ProcurementController.getVendorReturnableMaterials);
app.get('/api/vendors/:id/aging', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), ProcurementController.getVendorAging);
app.post('/api/vendors/:id/payment', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), ownPurchaseRefs, ProcurementController.recordPayment);
app.post('/api/vendors/:id/adjustment', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.recordAdjustment);
app.get('/api/suppliers', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.getAllVendors); // Alias
app.post('/api/suppliers', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.createVendor); // Alias

app.get('/api/procurement/orders', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.getPOs);
app.get('/api/procurement/orders/next-number', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.getNextPONumber);
app.get('/api/procurement/orders/:id', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.getOne);
app.post('/api/procurement/po', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.createPO);

// Purchase Orders — each branch works with its own vendors and orders (purchase-scope.ts)
app.get('/api/purchase-orders', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProcurementController.getPOs);
app.get('/api/purchase-orders/next-number', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProcurementController.getNextPONumber);
app.post('/api/purchase-orders', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownPurchaseRefs, ProcurementController.createPO);
app.get('/api/purchase-orders/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ProcurementController.getOne);
app.patch('/api/purchase-orders/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ownPurchaseRefs, ProcurementController.updatePO);
app.patch('/api/purchase-orders/:id/approve', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ProcurementController.approvePO);
app.patch('/api/purchase-orders/:id/advance', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ownPurchaseRefs, ProcurementController.recordAdvance);
app.patch('/api/purchase-orders/:id/cancel', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ProcurementController.cancelPO);
// Cancel the undelivered balance of a partially received PO (reason required).
app.patch('/api/purchase-orders/:id/short-close', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ProcurementController.shortClosePO);
app.delete('/api/purchase-orders/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ProcurementController.deletePO);
// PO-scoped goods receipt: one PO -> many GRNs, each GRN -> exactly one PO.
app.get('/api/purchase-orders/:poId/summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder', req => req.params.poId), GRNController.getPOSummary);
app.get('/api/purchase-orders/:poId/pending-items', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder', req => req.params.poId), GRNController.getPOPendingItems);
app.get('/api/purchase-orders/:poId/grns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder', req => req.params.poId), GRNController.getPOGRNs);
app.post('/api/purchase-orders/:poId/grns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder', req => req.params.poId), ownPurchaseRefs, GRNController.receiveAgainstPO);
// Manual reconciliation: Pay this PO using existing vendor advance balance
app.post('/api/purchase-orders/:id/apply-advance', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder'), ProcurementController.applyAdvance);
// Legacy receive endpoint (kept for backward compat; prefer GRN flow)
app.post('/api/purchase-orders/:id/receive', authenticate, authorizeRole(['SUPER_ADMIN']), ProcurementController.receiveGoods);

// GRN (Goods Receipt Notes) - Shared flow
app.get('/api/grn', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), GRNController.getAll);
// Must be registered before /api/grn/:id, or Express would route this to
// getById with id="generate-lot-number" instead.
app.get('/api/grn/generate-lot-number', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), GRNController.generateLotNumber);
app.get('/api/grn/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('goodsReceipt'), GRNController.getById);
app.get('/api/grn/po/:poId/remaining', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder', req => req.params.poId), GRNController.getRemainingQuantities);
app.post('/api/grn/from-po/:poId', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseOrder', req => req.params.poId), ownPurchaseRefs, GRNController.createFromPO);
app.patch('/api/grn/:id/approve', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('goodsReceipt'), GRNController.approve);
app.patch('/api/grn/:id/cancel', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('goodsReceipt'), GRNController.cancel);

// QC Inspection (Enterprise Workflow)
app.get('/api/qc/pending', authenticate, authorizeRole(['SUPER_ADMIN']), GRNController.getPendingInspections);
app.post('/api/qc/inspect', authenticate, authorizeRole(['SUPER_ADMIN']), GRNController.recordInspection);

// Vendor Invoices (3-way matching)
app.get('/api/vendor-invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), VendorInvoiceController.getAll);
app.post('/api/vendor-invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownPurchaseRefs, VendorInvoiceController.create);
app.post('/api/vendor-invoices/:id/match', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendorBill'), VendorInvoiceController.match);
app.post('/api/vendor-invoices/:id/approve', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendorBill'), VendorInvoiceController.approve);

// Franchise Management & Logistics
// Franchise Warehouse Setup (must be before /:id routes)
app.get('/api/franchise/warehouse/status', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.getWarehouseStatus);
app.post('/api/franchise/warehouse/setup', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.setupWarehouse);

app.get('/api/franchise', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.getAll);
// Creating a franchise also creates its admin login, so only HQ may do it.
app.post('/api/franchise', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.create);
app.get('/api/franchise/requests', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.getRequests);
app.post('/api/franchise/requests', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.createRequest);
app.post('/api/franchise/fulfill', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.fulfillRequest);
app.get('/api/franchise/transfers', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.getAllTransfers);
app.patch('/api/franchise/transfers/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.updateTransferStatus);
// Purchase order and receipt copies of goods a branch got from HQ (read only).
app.get('/api/franchise/hq-receipts', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res, next) => {
  try {
    const { user } = req as any;
    const q = req.query as Record<string, string>;
    const franchiseId = user.role === 'SUPER_ADMIN' ? q.franchiseId : user.franchiseId || '__UNASSIGNED__';
    res.json(await HqReceiptService.list({ franchiseId, search: q.search, page: q.page, pageSize: q.pageSize }));
  } catch (e) { next(e); }
});
app.use('/api/franchise/:id/documents', FranchiseDocumentRoutes);
app.get('/api/franchise/waiting-for-hq', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.getWaitingForHq);
app.get('/api/franchise/product-requests', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.getProductRequests);
app.get('/api/franchise/:id/photo', authenticate, authorizeRole(['SUPER_ADMIN','FRANCHISE_ADMIN']), FranchiseController.getPhoto);
app.get('/api/franchise/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.getOne);
app.post('/api/franchise/:id/verify-password', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.verifyDashboardPassword);
app.patch('/api/franchise/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.update);
app.delete('/api/franchise/:id', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.deleteFranchise);

// Franchise Product Requests (franchise → home house)
app.post('/api/franchise/product-requests', authenticate, authorizeRole(['FRANCHISE_ADMIN']), FranchiseController.createProductRequest);
app.patch('/api/franchise/product-requests/:id/approve', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.approveProductRequest);
app.patch('/api/franchise/product-requests/:id/reject', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.rejectProductRequest);
app.patch('/api/franchise/product-requests/:id/cancel', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.cancelProductRequest);
app.patch('/api/franchise/product-requests/:id', authenticate, authorizeRole(['SUPER_ADMIN']), FranchiseController.updateProductRequest);
app.delete('/api/franchise/product-requests/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseController.cancelProductRequest);

// User Governance Extensions
app.get('/api/franchise/:id/users', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), UserController.getByFranchise);
app.patch('/api/users/:id/reset-password', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), UserController.resetPassword);

// Governance & Settings
app.get('/api/settings/finished-goods-low-stock', authenticate, authorizeRole(['SUPER_ADMIN','FRANCHISE_ADMIN']), FinishedGoodsLowStockController.get);
app.put('/api/settings/finished-goods-low-stock', authenticate, authorizeRole(['SUPER_ADMIN']), FinishedGoodsLowStockController.update);
app.get('/api/settings', authenticate, authorizeRole(['SUPER_ADMIN']), SettingsController.getAll);
app.post('/api/settings', authenticate, authorizeRole(['SUPER_ADMIN']), SettingsController.setSetting);
app.get('/api/settings/company', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SettingsController.getCompanyProfile);
app.patch('/api/settings/company', authenticate, authorizeRole(['SUPER_ADMIN']), SettingsController.updateCompanyProfile);
app.get('/api/audit/logs', authenticate, authorizeRole(['SUPER_ADMIN']), AuditController.getLogs);

// POS (frontend-facing aliases with recipeId→productId resolution + auto loyalty)
app.post('/api/pos/checkout', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownParty, POSController.checkout);
// Estimated bill profit/loss (read-only; cost visible only to allowed roles).
app.post('/api/pos/profitability', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ProfitabilityController.estimatePos);
app.get('/api/pos/orders', authenticate, authorizeRole(['FRANCHISE_ADMIN']), POSController.getOrders);
app.get('/api/pos/settlement/today', authenticate, authorizeRole(['FRANCHISE_ADMIN']), POSController.getTodaySettlement);
app.get('/api/pos/settlement/latest', authenticate, authorizeRole(['FRANCHISE_ADMIN']), POSController.getLatestSettlement);
app.get('/api/pos/settlement/summary', authenticate, authorizeRole(['FRANCHISE_ADMIN']), POSController.getDailySummary);
app.post('/api/pos/settlement/close', authenticate, authorizeRole(['FRANCHISE_ADMIN']), POSController.closeDay);

// KDS — Kitchen Display System
app.get('/api/kds/orders', authenticate, authorizeRole(['FRANCHISE_ADMIN']), KDSController.getOrders);
app.patch('/api/kds/orders/:id/status', authenticate, authorizeRole(['FRANCHISE_ADMIN']), KDSController.updateStatus);


// Customers
app.get('/api/customers', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CustomerController.getAll);
app.post('/api/customers', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CustomerController.create);
app.get('/api/customers/ledger-summary', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, CustomerController.getLedgerSummary);
app.get('/api/customers/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CustomerController.getOne);
app.patch('/api/customers/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CustomerController.update);
app.get('/api/customers/:id/history', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('customer'), CustomerController.getHistory);
app.get('/api/customers/:id/items', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CustomerController.getItemHistory);
app.delete('/api/customers/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CustomerController.delete);

// Dealers & Business Partners
app.use('/api/dealers', DealerRoutes);
app.use('/api/business-partners', BusinessPartnerRoutes);

// Loyalty & Rewards
app.get('/api/loyalty/:customerId', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('customer', req => req.params.customerId), LoyaltyController.getLoyalty);
app.post('/api/loyalty/add-points', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('customer', fromBody('customerId')), LoyaltyController.addPoints);
app.post('/api/loyalty/redeem', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('customer', fromBody('customerId')), LoyaltyController.redeem);

// Waste & Loss
app.get('/api/waste', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), WasteController.getAll);
app.get('/api/waste/summary', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), WasteController.getSummary);
app.get('/api/waste/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('waste'), WasteController.getOne);
app.post('/api/waste', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), WasteController.create);

// Alerts System
app.use('/api/alerts', AlertRoutes);
app.get('/api/inventory/alerts', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), InventoryController.getAlerts);

// Warehouse
app.use('/api/warehouse', WarehouseRoutes);

// E-Way Bills (GST Rule 138)
app.use('/api/eway-bills', EWayBillRoutes);
app.use('/api/shipping', ShippingRoutes);

// File attachments (Sales Order Image / Document, …)
app.use('/api/attachments', AttachmentRoutes);

// Super Admin ⇄ Franchise chat (real-time part lives on the /chat socket namespace)
app.use('/api/chat', ChatRoutes);

// System Setup — first-run HQ/warehouse setup status
app.use('/api/setup', SetupRoutes);

// CRM — Pipelines
app.get('/api/crm/pipelines', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, CRMController.getPipelines);
app.post('/api/crm/pipelines', authenticate, authorizeRole(['SUPER_ADMIN']), CRMController.createPipeline);
app.patch('/api/crm/pipelines/:id', authenticate, authorizeRole(['SUPER_ADMIN']), CRMController.updatePipeline);
app.delete('/api/crm/pipelines/:id', authenticate, authorizeRole(['SUPER_ADMIN']), CRMController.deletePipeline);

// CRM — Leads
app.get('/api/crm/leads', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, CRMController.getLeads);
app.post('/api/crm/leads', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CRMController.createLead);
app.get('/api/crm/leads/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('lead'), CRMController.getLead);
app.patch('/api/crm/leads/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('lead'), CRMController.updateLead);
app.delete('/api/crm/leads/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('lead'), CRMController.deleteLead);

// CRM — Forms
app.get('/api/crm/forms', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, CRMController.getForms);
app.post('/api/crm/forms', authenticate, authorizeRole(['FRANCHISE_ADMIN']), CRMController.createForm);
app.patch('/api/crm/forms/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('form'), CRMController.updateForm);
app.delete('/api/crm/forms/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('form'), CRMController.deleteForm);

// CRM — Reports
app.get('/api/crm/reports/lead-source', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, CRMController.getLeadSourceReport);
app.get('/api/crm/reports/team-sales', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, CRMController.getTeamSalesReport);
app.get('/api/crm/reports/client-performance', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, CRMController.getClientPerformanceReport);


// ─── Employee Management ──────────────────────────────────────────────────────
app.get('/api/employees', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, EmployeeController.getAll);
app.post('/api/employees', authenticate, authorizeRole(['SUPER_ADMIN']), EmployeeController.create);
app.get('/api/employees/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee'), EmployeeController.getOne);
app.patch('/api/employees/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee'), EmployeeController.update);

app.get('/api/employees/:id/shifts', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee'), EmployeeController.getEmployeeShifts);
app.post('/api/employees/:id/clock-in', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee'), EmployeeController.clockIn);
app.post('/api/employees/:id/clock-out', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee'), EmployeeController.clockOut);
app.get('/api/attendance', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, EmployeeController.getAttendance);

app.get('/api/leave-types', authenticate, authorizeRole(['FRANCHISE_ADMIN']), EmployeeController.getLeaveTypes);
app.post('/api/leave-types', authenticate, authorizeRole(['SUPER_ADMIN']), EmployeeController.createLeaveType);
app.patch('/api/leave-types/:id', authenticate, authorizeRole(['SUPER_ADMIN']), EmployeeController.updateLeaveType);

app.get('/api/leaves', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, EmployeeController.getLeaves);
app.post('/api/leaves', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee', fromBody('employeeId')), EmployeeController.applyLeave);
app.patch('/api/leaves/:id/approve', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('leave'), EmployeeController.approveLeave);
app.get('/api/employees/:id/leave-balances', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee'), EmployeeController.getLeaveBalances);

app.get('/api/shifts', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, EmployeeController.getShifts);
app.post('/api/shifts', authenticate, authorizeRole(['SUPER_ADMIN']), EmployeeController.createShift);
app.post('/api/shifts/assign', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee', fromBody('employeeId')), EmployeeController.assignShift);

// ─── Payroll ──────────────────────────────────────────────────────────────────
app.get('/api/payroll/components', authenticate, authorizeRole(['FRANCHISE_ADMIN']), PayrollController.getComponents);
app.post('/api/payroll/components', authenticate, authorizeRole(['SUPER_ADMIN']), PayrollController.createComponent);
app.patch('/api/payroll/components/:id', authenticate, authorizeRole(['SUPER_ADMIN']), PayrollController.updateComponent);

app.get('/api/payroll/structures', authenticate, authorizeRole(['FRANCHISE_ADMIN']), PayrollController.getStructures);
app.post('/api/payroll/structures', authenticate, authorizeRole(['SUPER_ADMIN']), PayrollController.createStructure);
app.get('/api/payroll/structures/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), PayrollController.getStructure);
app.patch('/api/payroll/structures/:id', authenticate, authorizeRole(['SUPER_ADMIN']), PayrollController.updateStructure);

app.get('/api/payroll/runs', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, PayrollController.getPayrolls);
app.post('/api/payroll/runs', authenticate, authorizeRole(['SUPER_ADMIN']), PayrollController.createPayroll);
app.post('/api/payroll/runs/:id/process', authenticate, authorizeRole(['SUPER_ADMIN']), PayrollController.processPayroll);

app.get('/api/payroll/payslips', authenticate, authorizeRole(['FRANCHISE_ADMIN']), ownFranchiseOnly, PayrollController.getPayslips);
app.post('/api/payroll/payslips', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('employee', fromBody('employeeId')), PayrollController.createManualPayslip);
app.get('/api/payroll/payslips/:id', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('payslip'), PayrollController.getPayslip);
app.patch('/api/payroll/payslips/:id/mark-paid', authenticate, authorizeRole(['FRANCHISE_ADMIN']), owns('payslip'), PayrollController.markPaid);

// ─── Sales Module ─────────────────────────────────────────────────────────────
app.get('/api/sales/quotations', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getQuotations);
app.post('/api/sales/quotations', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownParty, SalesController.createQuotation);
app.get('/api/sales/quotations/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), SalesController.getQuotation);
app.patch('/api/sales/quotations/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), ownParty, SalesController.updateQuotation);
app.put('/api/sales/quotations/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), ownParty, SalesController.updateQuotation);
app.delete('/api/sales/quotations/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), SalesController.deleteQuotation);
app.post('/api/sales/quotations/:id/convert', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), SalesController.convertQuotation);
app.post('/api/sales/quotations/:id/convert-to-sale', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), SalesController.convertQuotationToSale);
app.post('/api/sales/quotations/:id/convert-to-sales-order', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), SalesController.convertQuotationToSalesOrder);
app.post('/api/estimates/:id/convert-to-sale', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), SalesController.convertQuotationToSale);
app.post('/api/estimates/:id/convert-to-sales-order', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('quotation'), SalesController.convertQuotationToSalesOrder);

app.get('/api/sales/orders', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getSalesOrders);
// Estimated order profit/loss (read-only; cost visible only to allowed roles).
app.post('/api/sales/orders/profitability', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ProfitabilityController.estimateSalesOrder);
app.post('/api/sales/orders', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownParty, SalesController.createSalesOrder);
app.get('/api/sales/orders/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('salesOrder'), SalesController.getSalesOrder);
app.patch('/api/sales/orders/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('salesOrder'), ownParty, SalesController.updateSalesOrder);
app.put('/api/sales/orders/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('salesOrder'), ownParty, SalesController.updateSalesOrder);
app.post('/api/sales/orders/:id/convert', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('salesOrder'), SalesController.convertSalesOrder);
app.post('/api/sales/orders/:id/convert-to-sale', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('salesOrder'), SalesController.convertSalesOrderToSale);

app.get('/api/sales/proforma-invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getProformaInvoices);
app.get('/api/sales/proforma-invoices/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('proforma'), SalesController.getProformaInvoice);
app.post('/api/sales/proforma-invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownParty, SalesController.createProformaInvoice);
app.put('/api/sales/proforma-invoices/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('proforma'), ownParty, SalesController.updateProformaInvoice);
app.patch('/api/sales/proforma-invoices/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('proforma'), ownParty, SalesController.updateProformaInvoice);
app.put('/api/sales/proforma-invoices/:id/status', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('proforma'), SalesController.updateProformaStatus);
app.post('/api/sales/proforma-invoices/:id/convert', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('proforma'), SalesController.convertProformaInvoice);
app.post('/api/sales/proforma-invoices/:id/convert-to-sales-order', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('proforma'), SalesController.convertProformaToSalesOrder);

app.get('/api/sales/invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getInvoices);
app.get('/api/sales/invoices/batch-options', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getInvoiceBatchOptions);
// Production > Set Price (finished-goods lot pricing) and lot selection for sales / POS.
app.get('/api/sales/set-price/lots', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LotPricingController.listLots);
app.get('/api/sales/set-price/lots/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LotPricingController.getLot);
app.get('/api/sales/set-price/products', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LotPricingController.listProducts);
app.get('/api/sales/set-price/products/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LotPricingController.getProduct);
app.put('/api/sales/set-price/products/:id/prices', authenticate, authorizeRole(['SUPER_ADMIN']), LotPricingController.setProductPrices);
app.get('/api/sales/lot-options', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), LotPricingController.saleLotOptions);
app.get('/api/sales/invoices/lot-suggestions', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try {
    const { InvoiceFulfilmentService } = await import('./modules/sales/invoice-fulfilment.service');
    const user = (req as any).user;
    const franchiseId = user.role === 'SUPER_ADMIN' ? (req.query.partyType === 'FRANCHISE' ? undefined : req.query.franchiseId as string | undefined) : user.franchiseId;
    const { canViewCost } = await import('./modules/sales/profitability');
    res.json(await InvoiceFulfilmentService.options(prisma, { productId: String(req.query.productId || ''), quantity: Number(req.query.quantity || 0), unit: req.query.unit as string | undefined, franchiseId, warehouseId: req.query.warehouseId as string | undefined }, canViewCost(user)));
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
app.get('/api/sales/invoices/:id/fulfilment', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try {
    const { InvoiceFulfilmentService } = await import('./modules/sales/invoice-fulfilment.service');
    const invoice = await prisma.invoice.findFirst({ where: { OR: [{ id: req.params.id }, { orderId: req.params.id }] }, include: { order: true } });
    if (!invoice || ((req as any).user.role !== 'SUPER_ADMIN' && invoice.order.franchiseId !== (req as any).user.franchiseId)) return res.status(404).json({ error: 'Invoice not found' });
    res.json(await InvoiceFulfilmentService.state(prisma, invoice.orderId));
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});
app.get('/api/sales/invoices/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.getInvoiceById);
app.get('/api/sales/invoices/:id/dispatch-review', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try { const { InvoiceDispatchService } = await import('./modules/sales/invoice-dispatch.service'); res.json(await InvoiceDispatchService.review(req.params.id, (req as any).user)); }
  catch (e: any) { res.status(/not found/i.test(e.message) ? 404 : 400).json({ error: e.message }); }
});
app.post('/api/sales/invoices/:id/dispatch-selected', authenticate, authorizeRole(['SUPER_ADMIN']), async (req, res) => {
  if (req.body?.confirm !== true) return res.status(400).json({ error: 'Explicit dispatch confirmation is required.' });
  try { const { InvoiceDispatchService } = await import('./modules/sales/invoice-dispatch.service'); res.json(await InvoiceDispatchService.post(req.params.id, (req as any).user)); }
  catch (e: any) { res.status(400).json({ error: e.message }); }
});
app.post('/api/sales/invoices', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownParty, FinanceController.createInvoice);
// Editing a saved invoice (the branch check is in the service).
app.get('/api/sales/invoices/:id/edit', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res, next) => {
  try { res.json(await InvoiceEditService.forEdit(req.params.id, (req as any).user)); } catch (error) { next(error); }
});
app.post('/api/sales/invoices/:id/edit-preview', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res, next) => {
  try { res.json(await InvoiceEditService.edit(req.params.id, req.body, (req as any).user, true)); } catch (error) { next(error); }
});
app.put('/api/sales/invoices/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res, next) => {
  try { res.json(await InvoiceEditService.edit(req.params.id, req.body, (req as any).user)); } catch (error) { next(error); }
});
app.post('/api/sales/invoices/:id/cancel', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FinanceController.cancelInvoice);

app.get('/api/sales/returns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getReturnOrders);
app.post('/api/sales/returns/preview', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.previewReturnOrder);
app.post('/api/sales/returns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.createReturnOrder);
app.patch('/api/sales/returns/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.updateReturnOrder);
app.post('/api/sales/returns/:id/refund', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.refundReturnOrder);

app.get('/api/sales/analytics', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getAnalytics);

app.get('/api/sales/delivery-challans', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getDeliveryChallans);
app.post('/api/sales/delivery-challans', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownParty, SalesController.createDeliveryChallan);
app.get('/api/sales/delivery-challans/prefill-from-invoice/:orderId', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getDeliveryChallanPrefill);
app.get('/api/sales/delivery-challans/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getDeliveryChallan);
app.patch('/api/sales/delivery-challans/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownParty, SalesController.updateDeliveryChallan);
app.delete('/api/sales/delivery-challans/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.deleteDeliveryChallan);
app.post('/api/sales/delivery-challans/:id/deliver', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.markDeliveryChallanDelivered);
app.post('/api/sales/delivery-challans/:id/convert-to-sale', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.convertDeliveryChallanToSale);

app.get('/api/sales/incoming-challans', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getIncomingChallans);
app.get('/api/sales/transit-stock', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getTransitStock);
app.get('/api/sales/dispatch-tracking', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getDispatchTracking);

app.get('/api/sales/delivery-challan-returns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.getDeliveryChallanReturns);
app.post('/api/sales/delivery-challan-returns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.createDeliveryChallanReturn);
app.post('/api/sales/delivery-challan-returns/:id/receive', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), SalesController.receiveDeliveryChallanReturn);

// ─── Purchase Module (RFQ & Returns) ─────────────────────────────────────────
app.get('/api/purchase/rfqs', authenticate, authorizeRole(['SUPER_ADMIN']), PurchaseController.getRFQs);
app.post('/api/purchase/rfqs', authenticate, authorizeRole(['SUPER_ADMIN']), PurchaseController.createRFQ);
app.get('/api/purchase/rfqs/:id', authenticate, authorizeRole(['SUPER_ADMIN']), PurchaseController.getRFQ);
app.patch('/api/purchase/rfqs/:id', authenticate, authorizeRole(['SUPER_ADMIN']), PurchaseController.updateRFQ);
app.post('/api/purchase/rfqs/:id/quotations', authenticate, authorizeRole(['SUPER_ADMIN']), PurchaseController.addVendorQuotation);
app.post('/api/purchase/rfqs/:id/convert-to-po', authenticate, authorizeRole(['SUPER_ADMIN']), PurchaseController.convertQuotationToPO);

// Purchase returns follow the vendor's branch, like every other purchase record.
app.get('/api/purchase/returns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), PurchaseController.getPurchaseReturns);
app.post('/api/purchase/returns', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownPurchaseRefs, PurchaseController.createPurchaseReturn);
app.patch('/api/purchase/returns/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseReturn'), PurchaseController.updatePurchaseReturn);

app.post('/api/purchase/requisitions', authenticate, authorizeRole(['SUPER_ADMIN']), PurchaseController.createRequisition);

// ─── Purchase Requests ───────────────────────────────────────────
app.get('/api/purchase-requests', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), PurchaseRequestController.getAll);
app.get('/api/purchase-requests/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseRequest'), PurchaseRequestController.getById);
app.post('/api/purchase-requests', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownPurchaseRefs, PurchaseRequestController.create);
app.patch('/api/purchase-requests/:id/status', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseRequest'), PurchaseRequestController.updateStatus);
app.delete('/api/purchase-requests/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('purchaseRequest'), PurchaseRequestController.deleteRequest);
// ─── Franchise Orders (Phase 7) ───────────────────────────────────────────────
app.get('/api/franchise-orders', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseOrderController.getAll);
app.post('/api/franchise-orders', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseOrderController.create);
app.get('/api/franchise-orders/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseOrderController.getById);
app.patch('/api/franchise-orders/:id/status', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseOrderController.updateStatus);
app.post('/api/franchise-orders/:id/payment', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), FranchiseOrderController.recordPayment);

// ─── GST Invoice (Phase 10) ────────────────────────────────────────────────────
app.get('/api/franchise-orders/:id/invoice', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), async (req, res) => {
  try {
    const isInterState = req.query.interState === 'true';
    const invoice = await GSTInvoiceService.generateFranchiseInvoice(req.params.id, isInterState, (req as any).user);
    res.json(invoice);
  } catch (e: any) { res.status(e.statusCode || 400).json({ error: e.message }); }
});

// ─── Vendor Ledger Balance ─────────────────────────────────────────────────────
app.get('/api/vendors/:id/balance', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('vendor'), async (req, res) => {
  try {
    const balance = await GSTInvoiceService.getVendorBalance(req.params.id);
    res.json(balance);
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});

// Centralized Error Handling
app.use(errorHandler);

export default app;
