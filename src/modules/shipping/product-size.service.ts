import type { Actor } from './types';
import prisma from '../../lib/prisma';
import { z } from 'zod';
import { parcel, field, suggestion, requireThat } from './validation';
import { audit } from './shipping.settings';

export function paging(q: Record<string, any>) {
  const page = Math.max(1, parseInt(q.page) || 1),
    pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 25));
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}
const active = { isActive: true, productType: 'FINISHED_GOOD' as const };

export async function sizes(q: Record<string, any>) {
  const { skip, take } = paging(q);
  const search = { contains: String(q.search || ''), mode: 'insensitive' as const };
  const base = { ...active, OR: [{ sku: search }, { name: search }] };
  const missing = { ...base, shippingSize: null };
  const where = q.missing === '1' ? missing : base;
  const products = await prisma.product.findMany({
    where,
    skip,
    take,
    include: { shippingSize: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }]
  });
  return {
    items: products.map(({ id, name, sku, shippingSize: s }) => ({
      productId: id,
      name,
      sku,
      weightGrams: s?.weightGrams ?? null,
      lengthCm: s?.lengthCm ?? null,
      breadthCm: s?.breadthCm ?? null,
      heightCm: s?.heightCm ?? null,
      suggestedWeightGrams: suggestion(sku || '') || suggestion(name)
    })),
    total: await prisma.product.count({ where }),
    missingCount: await prisma.product.count({ where: missing })
  };
}

export async function saveSizes(u: Actor, b: Record<string, any>) {
  const items = z
    .array(parcel.extend({ productId: field }))
    .min(1)
    .max(500)
    .parse(b.items);
  return prisma.$transaction(async (tx) => {
    requireThat(
      (await tx.product.count({ where: { ...active, id: { in: items.map((i) => i.productId) } } })) === items.length,
      'Select distinct active finished goods.'
    );
    for (const item of items) {
      const data = { ...item, updatedBy: u.userId };
      await tx.productShippingSize.upsert({ where: { productId: item.productId }, create: data, update: data });
    }
    await audit(tx, u, 'SIZES', undefined, { items });
    return { items };
  });
}
