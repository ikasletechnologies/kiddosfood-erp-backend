import prisma from '../../lib/prisma';
import {FINISHED_GOODS_LOW_STOCK_KEY,validateFinishedGoodsThreshold} from './finished-goods-low-stock';
import { FranchiseService } from '../franchise/franchise.service';
import { getStateFromGstin } from '../../utils/gst-tax.util';

export class SettingsService {
  /**
   * Get all system settings grouped by group name
   */
  static async getAllSettings() {
    return prisma.systemSetting.findMany();
  }

  static async setSetting(key: string, value: string, group: string = 'GENERAL', description?: string) {
    if(key===FINISHED_GOODS_LOW_STOCK_KEY){
      if(typeof value!=='string'||!/^\d+$/.test(value))validateFinishedGoodsThreshold(value);
      value=String(validateFinishedGoodsThreshold(Number(value)));
    }
    return prisma.systemSetting.upsert({
      where: { key },
      update: { value, group, description },
      create: { key, value, group, description },
    });
  }

  static async getSettingValue(key: string, defaultValue: string = ''): Promise<string> {
    const setting = await prisma.systemSetting.findUnique({ where: { key } });
    return setting?.value ?? defaultValue;
  }

  /**
   * Get core company profile
   */
  static async getCompanyProfile() {
    const raw = await this.getSettingValue('COMPANY_PROFILE', '');
    let profile: any = {};
    if (raw && raw.trim() !== '' && raw !== '{}') {
      try {
        profile = JSON.parse(raw);
      } catch {
        profile = {};
      }
    }

    // If profile has a GSTIN but no explicit state, derive state from GSTIN
    if (!profile.state) {
      if (profile.gstNumber || profile.gstin) {
        const stateFromGstin = getStateFromGstin(profile.gstin || profile.gstNumber);
        if (stateFromGstin) {
          profile.state = stateFromGstin;
        }
      }
    }

    // Default configuration for Kiddos Foods if setting is unpopulated in DB
    if (!profile.companyName && !profile.state) {
      profile = {
        companyName: 'Kiddos Foods',
        legalName: 'Kiddos Foods Private Limited',
        state: 'Tamil Nadu',
        gstNumber: '33AAAAA0000A1Z5',
        gstin: '33AAAAA0000A1Z5',
        city: 'Chennai',
        pincode: '600001',
        address: 'Central Plaza, Tech Hub, Chennai, Tamil Nadu',
        email: 'contact@kiddosfoods.com',
        phone: '1112223333',
        ...profile
      };
      await this.setSetting('COMPANY_PROFILE', JSON.stringify(profile), 'GENERAL', 'Enterprise Company Identity Data');
    }

    // Saved profiles carry either key of each pair; documents may read either one.
    const name = profile.name || profile.companyName || profile.legalName || '';
    const gstin = profile.gstin || profile.gstNumber || '';
    return { ...profile, name, companyName: name, gstin, gstNumber: gstin };
  }

  /**
   * Who is the seller on a document: HQ is the company profile, a branch is its
   * own registration. HQ's GSTIN is never printed on a branch's bill.
   */
  static async getSellerProfile(franchiseId?: string | null) {
    const profile = await this.getCompanyProfile();
    const hq = { ...profile, isBranch: false };
    if (!franchiseId) return hq;
    const branch = await prisma.franchise.findUnique({ where: { id: franchiseId } });
    if (!branch || branch.isHQ) return hq;
    return {
      name: branch.name,
      companyName: branch.name,
      legalName: branch.name,
      gstin: branch.gstNumber || '',
      gstNumber: branch.gstNumber || '',
      // Until the branch's GSTIN is entered it is treated as being in HQ's state.
      state: getStateFromGstin(branch.gstNumber) || hq.state,
      address: branch.address || branch.location || '',
      city: branch.location || '',
      pincode: branch.pincode || '',
      phone: branch.contactNum || '',
      email: '',
      isBranch: true,
    };
  }

  /**
   * Update core company profile
   */
  static async updateCompanyProfile(data: any) {
    // Details the screen does not send are kept. It edits `name` and `gstin`;
    // `companyName` and `gstNumber` are the older keys for the same values.
    const current = await this.getCompanyProfile();
    const name = data?.name || data?.companyName || current.name;
    const gstin = data?.gstin || data?.gstNumber || current.gstin;
    const value = JSON.stringify({ ...current, ...data, name, companyName: name, gstin, gstNumber: gstin });
    const setting = await this.setSetting('COMPANY_PROFILE', value, 'GENERAL', 'Enterprise Company Identity Data');
    try {
      return JSON.parse(setting.value);
    } catch {
      return data;
    }
  }
}
