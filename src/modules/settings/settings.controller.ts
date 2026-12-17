import { Request, Response } from 'express';
import { gstinConflict } from '../finance/gst-registration';
import { SettingsService } from './settings.service';

export class SettingsController {
  static async getAll(req: Request, res: Response) {
    try {
      const settings = await SettingsService.getAllSettings();
      res.json(settings);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async setSetting(req: Request, res: Response) {
    try {
      const { key, value, group, description } = req.body;
      const setting = await SettingsService.setSetting(key, value, group, description);
      res.status(200).json(setting);
    } catch (error) {
      res.status((error as any).statusCode || 500).json({ error: (error as Error).message });
    }
  }

  static async getCompanyProfile(req: Request, res: Response) {
    try {
      // ?franchiseId=<seller of the document>; `hq` asks for head office. Without
      // it HQ gets the company and a branch gets itself.
      const user = (req as any).user;
      const asked = typeof req.query.franchiseId === 'string' ? req.query.franchiseId : undefined;
      if (asked === undefined && user?.role === 'SUPER_ADMIN') return res.json(await SettingsService.getCompanyProfile());
      const seller = asked === undefined ? user?.franchiseId : asked === 'hq' ? null : asked;
      const profile = await SettingsService.getSellerProfile(seller);
      if (user?.role !== 'SUPER_ADMIN' && profile.isBranch && seller !== user?.franchiseId) return res.status(403).json({ error: 'Access denied to other franchise details' });
      res.json(profile);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async updateCompanyProfile(req: Request, res: Response) {
    try {
      const taken = await gstinConflict(req.body?.gstin || req.body?.gstNumber, 'hq');
      if (taken) return res.status(400).json({ error: taken });
      const profile = await SettingsService.updateCompanyProfile(req.body);
      res.json(profile);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }
}
