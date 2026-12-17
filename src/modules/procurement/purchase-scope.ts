import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';
import { FranchiseService } from '../franchise/franchise.service';
import { ActingUser, isSuperAdmin, ownerKeyOf } from '../../utils/ownership.util';

/**
 * Purchasing is kept per branch. A vendor belongs to one branch (franchiseId)
 * or to HQ (null); its orders, receipts, bills, payments, returns and ledger
 * belong to the same one.
 */

export type VendorScope = { franchiseId?: string | null };

/**
 * `where` on Vendor for a list. A branch always gets its own. HQ gets its own
 * books unless it asks for one branch (?franchiseId=<id>) or every branch
 * (?franchiseId=all).
 */
export async function vendorScope(user: ActingUser | undefined, requested?: unknown): Promise<VendorScope> {
  if (!isSuperAdmin(user)) return { franchiseId: user?.franchiseId || '__UNASSIGNED__' };
  const asked = typeof requested === 'string' ? requested.trim() : '';
  if (asked.toLowerCase() === 'all') return {};
  return { franchiseId: await branchIdOf(asked === 'hq' ? null : asked) };
}

/** The branch's id, or null when the id is empty or HQ's own. */
export async function branchIdOf(franchiseId: string | null | undefined, db: any = prisma): Promise<string | null> {
  return franchiseId ? FranchiseService.toInventoryScopeId(db, franchiseId) : null;
}

export const FINISHED_GOODS_FROM_HQ = 'Finished products come only from HQ. Send a Product Request instead of buying them from a vendor.';

/**
 * A branch buys materials and supplies, never finished (or bulk) products: those
 * come only from HQ's own production. The name/SKU check stops a finished
 * product being entered again as a "raw material".
 */
export async function assertBranchMayBuy(db: any, item: { name?: string | null; sku?: string | null; category?: string | null }) {
  if (item.category && !['RAW_MATERIAL', 'PACKAGING'].includes(item.category)) throw new AppError(FINISHED_GOODS_FROM_HQ, 400);
  const name = (item.name || '').trim();
  const sku = (item.sku || '').trim();
  const same = [
    ...(sku ? [{ sku: { equals: sku, mode: 'insensitive' } }] : []),
    ...(name ? [{ name: { equals: name, mode: 'insensitive' } }] : []),
  ];
  if (!same.length) return;
  const [product, stock] = await Promise.all([
    db.product.findFirst({ where: { productType: { not: 'SERVICE' }, OR: same }, select: { sku: true } }),
    db.inventoryItem.findFirst({ where: { category: { in: ['FINISHED_GOOD', 'SEMI_FINISHED'] }, OR: same }, select: { sku: true } }),
  ]);
  if (!product && !stock) return;
  // HQ's own master may use one name for a material and for a product.
  const material = await db.inventoryItem.findFirst({ where: { franchiseId: null, category: { in: ['RAW_MATERIAL', 'PACKAGING'] }, OR: same }, select: { id: true } });
  const sameSku = sku && [product?.sku, stock?.sku].some(s => (s || '').toLowerCase() === sku.toLowerCase());
  if (sameSku || !material) throw new AppError(`"${name || sku}" is a finished product. ${FINISHED_GOODS_FROM_HQ}`, 400);
}

/** Refuses an order line that names a catalogue product. The order form repeats the material's own id as `productId`: that is none. */
export async function assertNoProductLine(db: any, line: { productId?: string | null; isBulk?: boolean; inventoryItemId?: string | null }) {
  const product = line.productId ? await db.product.findUnique({ where: { id: line.productId }, select: { id: true } }) : null;
  if (line.isBulk || product || (line.productId && !line.inventoryItemId)) throw new AppError(FINISHED_GOODS_FROM_HQ, 400);
}

/**
 * The branch's own stock record for a material on its order. A material picked
 * from HQ's list is copied (name, unit, HSN, tax rate; not HQ's cost or stock),
 * because receiving against HQ's record would put the goods into HQ's stock.
 */
export async function branchMaterial(db: any, branchId: string, item: any) {
  await assertBranchMayBuy(db, item);
  if (item.franchiseId === branchId) return item;
  if (item.franchiseId) throw new AppError(`"${item.name}" belongs to a different branch.`, 403);
  const own = await db.inventoryItem.findFirst({ where: { franchiseId: branchId, sku: { equals: item.sku, mode: 'insensitive' } } });
  if (own) return own;
  return db.inventoryItem.create({
    data: {
      name: item.name, sku: item.sku, category: item.category, unit: item.unit, baseUnitId: item.baseUnitId,
      hsnCode: item.hsnCode, gstRate: item.gstRate, minimumStock: item.minimumStock, currentStock: 0, costPrice: 0, franchiseId: branchId,
    },
  });
}

/** An order may only use the books, account and warehouse of the vendor's own branch, whoever enters it. */
export async function assertSameBooks(db: any, vendorId: string, refs: { franchiseId?: string | null; accountId?: string | null; warehouseId?: string | null }) {
  const vendor = await db.vendor.findUnique({ where: { id: vendorId }, select: { franchiseId: true } });
  if (!vendor) throw new AppError('Vendor not found.', 404);
  const owner = await ownerKeyOf(vendor.franchiseId, db);
  if (refs.franchiseId !== undefined && (await ownerKeyOf(refs.franchiseId, db)) !== owner) throw new AppError('This vendor belongs to a different branch.', 403);
  if (refs.accountId) {
    const account = await db.account.findUnique({ where: { id: refs.accountId }, select: { franchiseId: true } });
    if (account && (await ownerKeyOf(account.franchiseId, db)) !== owner) throw new AppError('Pay this vendor from an account of the same branch.', 403);
  }
  if (refs.warehouseId) {
    const warehouse = await db.warehouse.findUnique({ where: { id: refs.warehouseId }, select: { primaryForFranchises: { select: { id: true, isHQ: true } } } });
    const branches = (warehouse?.primaryForFranchises || []).filter((f: any) => !f.isHQ).map((f: any) => f.id);
    const fits = vendor.franchiseId ? branches.includes(vendor.franchiseId) : branches.length === 0;
    if (!warehouse || !fits) throw new AppError('Choose a warehouse of the same branch as the vendor.', 403);
  }
}
