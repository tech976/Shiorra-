#!/usr/bin/env node
/**
 * rupee-test.js — set up and tear down a ₹1 payment-gateway smoke test.
 *
 * WHY A COUPON AND NOT A PRICE CHANGE
 * Repricing a product to ₹1 exposes that price to every visitor for as long as
 * the window is open: anyone browsing can buy the real product for ₹1, and the
 * card/home/PDP all show ₹1. A single-use FIXED coupon reaches the same ₹1
 * total while the public price stays untouched, the code is secret, and
 * usageLimit:1 means it cannot be spent twice even if it leaks.
 *
 * The coupon is sized so ONE unit of the chosen product lands on exactly 100
 * paise — Razorpay's hard minimum. minSubtotal pins it to that single product's
 * price, so it cannot be stacked onto a cheaper or larger cart for a windfall.
 *
 * Shipping is read from cartController.shippingFor rather than assumed, so
 * this stays correct if the free-shipping rule changes. It matters: while the
 * flat ₹49-under-₹999 rule was live, a genuine ₹1 price dropped the subtotal
 * under the threshold and the customer was charged ₹50. Shipping is free on
 * every order as of 2026-11-26, so both routes now land on ₹1 -- but the
 * coupon is still the safer one, because it does not publish the ₹1.
 *
 *   node scripts/rupee-test.js status
 *   node scripts/rupee-test.js up [slug]     # default: joint-max
 *   node scripts/rupee-test.js down          # removes coupon, restores price
 *   node scripts/rupee-test.js price <slug>  # the blunt alternative: real ₹1 price
 */
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
// Single source of truth for the shipping rule -- never re-state it here.
const { shippingFor } = require('../src/controllers/cartController');

const prisma = new PrismaClient();
const CODE = 'RE1TEST';
const STATE = path.join(__dirname, '.rupee-test-state.json');
const readState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } };
const writeState = (s) => fs.writeFileSync(STATE, JSON.stringify(s, null, 2));
const rs = (p) => '₹' + (p / 100).toLocaleString('en-IN');

async function status() {
  const products = await prisma.product.findMany({
    select: { slug: true, name: true, priceInPaise: true, stock: true, active: true },
    orderBy: { slug: 'asc' },
  });
  console.log('\nPRODUCTS');
  for (const p of products) {
    const flags = [p.active ? 'active' : 'INACTIVE', `stock ${p.stock}`];
    if (p.priceInPaise <= 100) flags.push('*** ₹1 TEST PRICE — NOT RESTORED ***');
    console.log(`  ${p.slug.padEnd(20)} ${rs(p.priceInPaise).padStart(8)}  ${flags.join(', ')}`);
  }
  const c = await prisma.coupon.findUnique({ where: { code: CODE } });
  console.log('\nTEST COUPON');
  if (!c) console.log('  none — clean.');
  else console.log(`  ${c.code}: ${rs(c.value)} off, min ${rs(c.minSubtotal)}, used ${c.usedCount}/${c.usageLimit ?? '∞'}, ` +
    `${c.active ? 'ACTIVE' : 'inactive'}, expires ${c.expiresAt ? c.expiresAt.toISOString().slice(0, 10) : 'never'}`);
  const st = readState();
  if (st.slug) console.log(`\nPENDING RESTORE: ${st.slug} original price ${rs(st.originalPriceInPaise)} — run "down".`);
  console.log();
}

async function up(slug) {
  const p = await prisma.product.findUnique({ where: { slug } });
  if (!p) throw new Error(`No product with slug "${slug}".`);
  if (!p.active) throw new Error(`"${slug}" is inactive — it cannot be bought. Activate it first.`);
  if (p.stock < 1) throw new Error(`"${slug}" has stock ${p.stock} — a test order needs at least 1.`);

  const value = p.priceInPaise - 100;          // leaves exactly ₹1
  if (value <= 0) throw new Error(`"${slug}" costs ${rs(p.priceInPaise)} — already at or below ₹1.`);

  const expiresAt = new Date(Date.now() + 3 * 24 * 3600 * 1000);
  const data = {
    type: 'FIXED', value, minSubtotal: p.priceInPaise,
    usageLimit: 1, usedCount: 0, active: true, expiresAt,
    notes: `Gateway smoke test for ${slug}. One unit -> exactly ₹1. Single use. Remove with "down".`,
  };
  const c = await prisma.coupon.upsert({ where: { code: CODE }, update: data, create: { code: CODE, ...data } });

  console.log(`\n✅  Test coupon ready — public price stays ${rs(p.priceInPaise)}.\n`);
  console.log(`    code          ${c.code}`);
  console.log(`    product       ${p.name} (${slug})`);
  const ship = shippingFor(p.priceInPaise);
  const total = p.priceInPaise - value + ship;
  console.log(`    cart total    ${rs(total)}  (${rs(p.priceInPaise)} − ${rs(value)} + ${rs(ship)} shipping)`);
  if (total !== 100) {
    console.log(`    ⚠  that is ${total} paise, not 100. Razorpay rejects under 100 and`);
    console.log(`       the shipping rule must have changed — check shippingFor().`);
  }
  console.log(`    uses          1 only, expires ${expiresAt.toISOString().slice(0, 10)}\n`);
  console.log(`    1. Add exactly ONE ${p.name} to the cart`);
  console.log(`    2. Apply code ${c.code} in the cart — total must read ₹1`);
  console.log(`    3. Pay. Then: node scripts/rupee-test.js down\n`);
}

async function price(slug) {
  const p = await prisma.product.findUnique({ where: { slug } });
  if (!p) throw new Error(`No product with slug "${slug}".`);
  if (p.priceInPaise <= 100) throw new Error(`"${slug}" is already ${rs(p.priceInPaise)}.`);
  const st = readState();
  if (st.slug && st.slug !== slug) throw new Error(`"${st.slug}" is still awaiting restore — run "down" first.`);
  writeState({ slug, originalPriceInPaise: p.priceInPaise, originalMrpInPaise: p.mrpInPaise, at: new Date().toISOString() });
  await prisma.product.update({ where: { slug }, data: { priceInPaise: 100 } });
  const ship = shippingFor(100);
  console.log(`\n⚠️   ${p.name} is now ₹1 PUBLICLY. Anyone can buy it at that price.`);
  console.log(`    Original ${rs(p.priceInPaise)} recorded in scripts/.rupee-test-state.json`);
  console.log(`    Customer pays ${rs(100 + ship)} (₹1 + ${rs(ship)} shipping).`);
  if (ship > 0) {
    console.log(`    A ₹1 subtotal sits under the free-shipping threshold, so this is`);
    console.log(`    NOT a ₹1 charge. Use "up" instead for an exact ₹1 total.`);
  }
  console.log(`    Restore the moment you are done:  node scripts/rupee-test.js down\n`);
}

async function down() {
  const c = await prisma.coupon.findUnique({ where: { code: CODE } });
  if (c) { await prisma.coupon.delete({ where: { code: CODE } }); console.log(`removed coupon ${CODE} (used ${c.usedCount}x)`); }
  else console.log('no test coupon to remove');

  const st = readState();
  if (st.slug) {
    await prisma.product.update({
      where: { slug: st.slug },
      data: { priceInPaise: st.originalPriceInPaise, mrpInPaise: st.originalMrpInPaise },
    });
    console.log(`restored ${st.slug} to ${rs(st.originalPriceInPaise)}`);
    fs.unlinkSync(STATE);
  } else {
    console.log('no price to restore');
  }
  await status();
}

const [cmd, slug] = process.argv.slice(2);
const run = {
  status, down,
  up: () => up(slug || 'joint-max'),
  price: () => { if (!slug) throw new Error('price needs a slug, e.g. price joint-max'); return price(slug); },
}[cmd];

if (!run) { console.error('usage: node scripts/rupee-test.js status|up [slug]|price <slug>|down'); process.exit(1); }
run()
  .catch((e) => { console.error('\n✖ ' + e.message + '\n'); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
