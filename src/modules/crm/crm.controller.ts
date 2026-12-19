import { Request, Response } from 'express';
import { CRMService } from './crm.service';
import { LeadStatus } from '@prisma/client';
import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error.middleware';

/** A branch may give a lead only to its own people. */
async function assertAssignee(user: any, assigneeId: unknown) {
  if (user?.role === 'SUPER_ADMIN' || typeof assigneeId !== 'string' || !assigneeId) return;
  const assignee = await prisma.user.findUnique({ where: { id: assigneeId }, select: { franchiseId: true } });
  if (!assignee || assignee.franchiseId !== user.franchiseId) throw new AppError('A lead can be assigned only to a user of your own branch.', 403);
}

export class CRMController {
  // ─── Pipelines ──────────────────────────────────────────────────────────────
  static async getPipelines(req: Request, res: Response) {
    try {
      const pipelines = await CRMService.getAllPipelines(req.query.franchiseId as string | undefined);
      res.json(pipelines);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async createPipeline(req: Request, res: Response) {
    try {
      const pipeline = await CRMService.createPipeline(req.body);
      res.status(201).json(pipeline);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async updatePipeline(req: Request, res: Response) {
    try {
      const pipeline = await CRMService.updatePipeline(req.params.id, req.body);
      res.json(pipeline);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async deletePipeline(req: Request, res: Response) {
    try {
      await CRMService.deletePipeline(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  // ─── Leads ───────────────────────────────────────────────────────────────────
  static async getLeads(req: Request, res: Response) {
    try {
      const leads = await CRMService.getLeads({
        franchiseId: req.query.franchiseId as string | undefined,
        pipelineId: req.query.pipelineId as string,
        status: req.query.status as LeadStatus,
        search: req.query.search as string,
        assigneeId: req.query.assigneeId as string
      });
      res.json(leads);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getLead(req: Request, res: Response) {
    try {
      const lead = await CRMService.getLeadById(req.params.id);
      if (!lead) return res.status(404).json({ error: 'Lead not found' });
      res.json(lead);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async createLead(req: Request, res: Response) {
    try {
      const creatorId = (req as any).user?.userId;
      await assertAssignee((req as any).user, req.body?.assigneeId);
      const lead = await CRMService.createLead({ ...req.body, creatorId });
      res.status(201).json(lead);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async updateLead(req: Request, res: Response) {
    try {
      const { id: _id, creatorId: _creatorId, ...changes } = req.body || {};
      await assertAssignee((req as any).user, changes.assigneeId);
      const lead = await CRMService.updateLead(req.params.id, changes);
      res.json(lead);
    } catch (error: any) {
      res.status(error.statusCode || 500).json({ error: error.message });
    }
  }

  static async deleteLead(req: Request, res: Response) {
    try {
      await CRMService.deleteLead(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  // ─── Forms ───────────────────────────────────────────────────────────────────
  static async getForms(req: Request, res: Response) {
    try {
      const forms = await CRMService.getForms({
        franchiseId: req.query.franchiseId as string | undefined,
        pipelineId: req.query.pipelineId as string,
        status: req.query.status as string
      });
      res.json(forms);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async createForm(req: Request, res: Response) {
    try {
      const creatorId = (req as any).user?.userId;
      const form = await CRMService.createForm({ ...req.body, creatorId });
      res.status(201).json(form);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async updateForm(req: Request, res: Response) {
    try {
      const form = await CRMService.updateForm(req.params.id, req.body);
      res.json(form);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async deleteForm(req: Request, res: Response) {
    try {
      await CRMService.deleteForm(req.params.id);
      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  // ─── Reports ─────────────────────────────────────────────────────────────────
  static async getLeadSourceReport(req: Request, res: Response) {
    try {
      const data = await CRMService.getLeadSourceReport({
        franchiseId: req.query.franchiseId as string | undefined,
        pipelineId: req.query.pipelineId as string,
        dateFrom: req.query.dateFrom as string,
        dateTo: req.query.dateTo as string,
        assigneeId: req.query.assigneeId as string
      });
      res.json(data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getTeamSalesReport(req: Request, res: Response) {
    try {
      const data = await CRMService.getTeamSalesReport({
        franchiseId: req.query.franchiseId as string | undefined,
        pipelineId: req.query.pipelineId as string,
        dateFrom: req.query.dateFrom as string,
        dateTo: req.query.dateTo as string
      });
      res.json(data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  static async getClientPerformanceReport(req: Request, res: Response) {
    try {
      const data = await CRMService.getClientPerformanceReport({
        franchiseId: req.query.franchiseId as string | undefined,
        pipelineId: req.query.pipelineId as string,
        dateFrom: req.query.dateFrom as string,
        dateTo: req.query.dateTo as string
      });
      res.json(data);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }
}
