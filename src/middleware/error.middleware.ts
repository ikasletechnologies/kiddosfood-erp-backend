import { Request, Response, NextFunction } from 'express';

export class AppError extends Error {
  constructor(public message: string, public statusCode: number = 400) {
    super(message);
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

export const errorHandler = (err: any, req: Request, res: Response, _next: NextFunction) => {
  const statusCode = err.statusCode || 500;
  // Database errors carry SQL and file paths; they go to the log, not to the browser.
  const isDatabaseError = typeof err.name === 'string' && err.name.startsWith('Prisma');
  const message = isDatabaseError ? 'Something went wrong. Please try again.' : err.message || 'Internal Server Error';

  // Only log stack trace for 500 errors or real bugs
  if (statusCode >= 500) {
    console.error(`[Error] ${req.method} ${req.url}:`, err);
  } else {
    console.warn(`[Warn] ${req.method} ${req.url}: ${message}`);
  }

  res.status(statusCode).json({
    status: 'error',
    statusCode,
    message,
    ...(process.env.NODE_ENV === 'development' && statusCode >= 500 && { stack: err.stack })
  });
};
