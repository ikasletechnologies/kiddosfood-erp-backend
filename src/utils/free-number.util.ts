/**
 * The next unused running number. The caller must be in a transaction: the
 * lock makes parallel requests wait, so two documents never get the same one.
 */
export async function nextFreeNumber(tx: any, lockName: string, start: number, format: (n: number) => string, isTaken: (value: string) => Promise<unknown>): Promise<string> {
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext(${lockName}))) l`;
  let n = start;
  while (await isTaken(format(n))) n += 1;
  return format(n);
}
