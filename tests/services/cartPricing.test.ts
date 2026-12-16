/**
 * Cart discount calculation — TDD RED phase (test written before implementation).
 * Run with:
 *   node node_modules/esbuild/bin/esbuild tests/services/cartPricing.test.ts \
 *     --bundle --platform=node --outfile=dist/cartPricing.test.cjs --log-level=error \
 *     && node dist/cartPricing.test.cjs
 */
import assert from 'node:assert/strict';
import { calculateDiscount, type CartItem } from '../../src/services/cartPricing.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (err) { console.error('FAIL - ' + name); throw err; }
}

async function main() {
  await test('empty cart gives no discount', () => {
    assert.equal(calculateDiscount([]), 0);
  });

  await test('cart below 1000 kr gives no discount', () => {
    const items: CartItem[] = [{ name: 'Melk', price: 79, quantity: 2 }];
    assert.equal(calculateDiscount(items), 0);
  });

  await test('cart at exactly 1000 kr gives no discount', () => {
    const items: CartItem[] = [{ name: 'Kaffe', price: 500, quantity: 2 }];
    assert.equal(calculateDiscount(items), 0);
  });

  await test('cart over 1000 kr gives 10% discount', () => {
    const items: CartItem[] = [{ name: 'Kaffe', price: 450, quantity: 3 }]; // 1350 kr total
    assert.equal(calculateDiscount(items), 135);
  });

  console.log('\n' + passed + ' tests passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
