// The company name saved under either key reaches every document, and saving
// Company Settings keeps the details that screen does not send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requireTestDatabase, ensureHq } from '../helpers/fixtures';
import { SettingsService } from '../../../modules/settings/settings.service';

requireTestDatabase();

test('company name and unsent details survive a save', async () => {
  const hq = await ensureHq();
  await SettingsService.setSetting('COMPANY_PROFILE', JSON.stringify({ companyName: 'Old Foods', gstNumber: '33AAAAA0000A1Z5', state: 'Tamil Nadu', city: 'Chennai', pincode: '600001' }));
  const before = await SettingsService.getCompanyProfile();
  assert.deepEqual([before.name, before.gstin], ['Old Foods', '33AAAAA0000A1Z5']);

  await SettingsService.updateCompanyProfile({ name: 'New Foods', gstin: '33BBBBB0000B1Z5', address: 'New Road' });
  for (const p of [await SettingsService.getCompanyProfile(), await SettingsService.getSellerProfile(hq.id)]) {
    assert.deepEqual([p.name, p.companyName, p.gstin, p.gstNumber, p.address, p.city, p.pincode],
      ['New Foods', 'New Foods', '33BBBBB0000B1Z5', '33BBBBB0000B1Z5', 'New Road', 'Chennai', '600001']);
  }
});
