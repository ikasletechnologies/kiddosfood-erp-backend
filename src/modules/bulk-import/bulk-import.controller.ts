import { Request, Response } from 'express';
import { BulkImportService } from './bulk-import.service';

/** POST { rows, dryRun } → { results }. A bad document never stops the others. */
const handler = (run: typeof BulkImportService.salesInvoices) => async (req: Request, res: Response) => {
  try {
    res.json({ results: await run(req.body?.rows, { dryRun: req.body?.dryRun !== false, actor: (req as any).user }) });
  } catch (error: any) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
};

export const BulkImportController = {
  salesInvoices: handler((rows, options) => BulkImportService.salesInvoices(rows, options)),
  recipes: handler((rows, options) => BulkImportService.recipes(rows, options)),
};
