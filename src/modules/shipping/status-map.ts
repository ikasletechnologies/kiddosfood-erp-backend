const groups = {
  AWB_ASSIGNED: [1, 2, 52],
  PICKUP_SCHEDULED: [3, 4, 5, 13, 15, 19, 20, 27],
  CANCEL_REQUESTED: [16],
  PICKED_UP: [42],
  IN_TRANSIT: [6, 18, 22, 23, 38, 39, 73, 76, 77],
  OUT_FOR_DELIVERY: [17],
  DELIVERY_FAILED: [21],
  RTO_INITIATED: [9, 74],
  RTO_IN_TRANSIT: [46, 41, 40, 78],
  DELIVERED: [7],
  CANCELLED: [8, 45],
  RTO_DELIVERED: [10, 14],
  LOST: [12, 93],
  DAMAGED: [24, 25, 44]
};
export const statuses = ['DRAFT', 'FAILED', 'PROCESSING', 'NEEDS_CHECK', ...Object.keys(groups)];
export const finals = statuses.slice(-5);
export const mapped = (id: number) => Object.entries(groups).find(([, ids]) => ids.includes(id))?.[0];

export function advances(
  row: {
    status: string;
    statusAt: Date | null;
  },
  next: string | undefined,
  time: Date
) {
  // With no timestamp or tied scans, only forward progress is reliable.
  if (!next || finals.includes(row.status)) return false;
  if (row.statusAt && +time !== +row.statusAt) return time > row.statusAt;
  return statuses.indexOf(next) > statuses.indexOf(row.status);
}

export function ist(value: string, fallback = new Date()) {
  if (!value) return fallback;
  const date = value.replace(/^(\d\d) (\d\d) (\d{4}) /, '$3-$2-$1 ').replace(' ', 'T');
  const d = new Date(date + (/Z$|[+-]\d\d:?\d\d$/.test(date) ? '' : '+05:30'));
  return isNaN(+d) ? fallback : d;
}
