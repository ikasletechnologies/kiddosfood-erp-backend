import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importRowPrices, isSameImportedProduct, skuCandidate } from '../../modules/product/finished-goods-import';

test('franchise prices are kept as entered, MRP sets the customer price less GST', () => {
  assert.deepEqual(importRowPrices({ name: 'LEMON', franchisePrice: 24.375, upcountryFranchisePrice: 28, mrp: 40 }, 5, false),
    { customerPrice: 38.1, franchisePrice: 24.38, upcountryFranchisePrice: 28, mrp: 40 });
});
test('GST-inclusive franchise prices are converted, an explicit selling price wins over the MRP', () => {
  assert.deepEqual(importRowPrices({ name: 'X', sellingPrice: 90, franchisePrice: 105, mrp: 120 }, 5, true),
    { customerPrice: 90, franchisePrice: 100, mrp: 120 });
});
test('blank and zero prices are left out, bad prices are rejected', () => {
  assert.deepEqual(importRowPrices({ name: 'X', franchisePrice: 0 }, 5, false), {});
  assert.throws(() => importRowPrices({ name: 'X', franchisePrice: -1 }, 5, false), /Local franchise price/);
  assert.throws(() => importRowPrices({ name: 'X', mrp: NaN }, 5, false), /MRP/);
});
test('the same name in another category is another product', () => {
  const noodles = { name: 'foxtail millet', category: 'Millet noodles' };
  assert.equal(isSameImportedProduct(noodles, { name: 'FOXTAIL  MILLET', category: 'MILLET NOODLE' }), true);
  assert.equal(isSameImportedProduct(noodles, { name: 'foxtail millet', category: 'Millet pasta' }), false);
  assert.equal(isSameImportedProduct({ ...noodles, category: 'FINISHED_GOOD' }, noodles), true);
  assert.equal(isSameImportedProduct(noodles, { name: 'little millet', category: 'Millet noodles' }), false);
});
test('numbered SKUs keep the pack size last', () => {
  assert.equal(skuCandidate('FG-KARU-500G', '500G', 1), 'FG-KARU-500G');
  assert.equal(skuCandidate('FG-KARU-500G', '500G', 2), 'FG-KARU2-500G');
  assert.equal(skuCandidate('FG-KARU', '', 2), 'FG-KARU-2');
});
