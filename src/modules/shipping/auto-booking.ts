import prisma from '../../lib/prisma';
import { settings } from './shipping.settings';
import { candidates } from './source.service';
import { draft, book } from './shipment.service';
import { rates } from './provider';
import { mode } from './gateway';
import { AppError } from '../../middleware/error.middleware';
const system = { role: 'SUPER_ADMIN', userId: 'system' };

export async function autoBook() {
  if (mode() === 'off') return;
  const cfg = await settings();
  if (!cfg.autoBooking || !cfg.autoBookingSince) return;
  let attempts = 0;
  for (const doc of await candidates(system, { allow: cfg.allowFranchiseBooking }, new Date(cfg.autoBookingSince))) {
    if (attempts >= 10) break;
    const source = { sourceType: doc.type, sourceId: doc.id };
    if (await prisma.shipment.findFirst({ where: { ...source, mode: mode() } })) continue;
    let row;
    try {
      row = await draft(system, source, true);
      if (row.lastError) continue;
      if (row.weightGrams > cfg.maxAutoWeightGrams) throw new AppError('Parcel exceeds automatic weight limit.');
      const { couriers } = await rates(row);
      const choice =
        cfg.courierRule === 'PREFERRED'
          ? cfg.preferredCourierIds.map((id) => couriers.find((c) => c.courierId === id)).find(Boolean)
          : cfg.courierRule === 'FASTEST'
            ? couriers.sort((a, b) => (a.estimatedDays ?? Infinity) - (b.estimatedDays ?? Infinity))[0]
            : couriers[0];
      if (!choice || choice.rate > cfg.maxAutoCharge)
        throw new AppError('No eligible courier within the automatic charge limit.');
      attempts++;
      await book(system, row, { courierId: choice.courierId, confirmedCharge: choice.rate });
    } catch (e) {
      if (row)
        await prisma.shipment.updateMany({
          where: { id: row.id, status: 'DRAFT' },
          data: { lastError: e instanceof AppError ? e.message : 'Review shipment before booking.' }
        });
    }
  }
}
