import { NextFunction, Request, Response } from 'express';
import { AppError } from './error.middleware';

/**
 * Stops password and OTP guessing: after `max` failures for a key it refuses
 * more tries until the window ends. Counts are kept in this server's memory,
 * so a restart clears them and several servers would each keep their own.
 */
export class AttemptLimiter {
  private readonly failures = new Map<string, { count: number; until: number }>();

  constructor(private readonly max: number, private readonly windowMs: number) {}

  check(key: string) {
    const entry = this.failures.get(key);
    if (!entry) return;
    if (entry.until <= Date.now()) { this.failures.delete(key); return; }
    if (entry.count >= this.max) {
      throw new AppError(`Too many wrong attempts. Try again in ${Math.ceil((entry.until - Date.now()) / 60000)} minute(s).`, 429);
    }
  }

  fail(key: string) {
    const now = Date.now();
    if (this.failures.size >= 10000) for (const [k, v] of this.failures) if (v.until <= now) this.failures.delete(k);
    const entry = this.failures.get(key);
    if (entry && entry.until > now) entry.count += 1;
    else this.failures.set(key, { count: 1, until: now + this.windowMs });
  }

  clear(key: string) { this.failures.delete(key); }
}

/** Limits requests that end in 401, per caller address and `keyOf` (the account tried). */
export const limitFailures = (name: string, keyOf: (req: Request) => string, max = 10, windowMs = 15 * 60 * 1000) => {
  const limiter = new AttemptLimiter(max, windowMs);
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${name}:${req.ip}:${keyOf(req)}`;
    try { limiter.check(key); } catch (error) { return next(error); }
    res.on('finish', () => {
      if (res.statusCode === 401) limiter.fail(key);
      else if (res.statusCode < 400) limiter.clear(key);
    });
    next();
  };
};
