import { NextFunction, Request, Response } from 'express';

/**
 * API request log. Only listed metadata is written: method, path, status, time,
 * the NAMES of the fields sent, and the error message of a failed request.
 * Field values, query values and response data (customer, partner, price and
 * account details) are never logged.
 */
const METHOD_ICONS: Record<string, string> = { GET: '🟢', POST: '🔵', PUT: '🟡', PATCH: '🟡', DELETE: '🔴' };

const names = (value: unknown): string =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).slice(0, 40).join(', ') : '';

export function requestLog(req: Request, res: Response, next: NextFunction) {
  const start = Date.now();
  const requestId = Math.random().toString(36).substring(7);
  const path = req.originalUrl.split('?')[0];

  console.log(`\n🚀 [${METHOD_ICONS[req.method] || '⚪'} ${req.method}] ${path} (ID: ${requestId})`);
  const query = names(req.query);
  if (query) console.log(`   🔸 Query fields: ${query}`);
  const body = req.method === 'GET' ? '' : names(req.body);
  if (body) console.log(`   🔸 Body fields: ${body}`);

  let errorMessage: string | undefined;
  const originalJson = res.json.bind(res);
  res.json = (payload: any) => {
    if (res.statusCode >= 400) {
      const message = payload?.error ?? payload?.message;
      if (typeof message === 'string') errorMessage = message.slice(0, 500);
    }
    return originalJson(payload);
  };

  res.on('finish', () => {
    const failed = res.statusCode >= 400;
    console.log(`${failed ? '❌' : '✅'} [RESPONSE] ${res.statusCode} - ${Date.now() - start}ms (ID: ${requestId})${errorMessage ? ` ${errorMessage}` : ''}`);
  });

  next();
}
