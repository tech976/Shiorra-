// Multi-pack ("plan") prices — the ONE place they live.
//
// Keyed by product slug → { base, packs: { packs: TOTAL price in paise } }.
// `base` is the single-pack price those totals were set against. One pack is
// always the product's own priceInPaise, and when that is changed in the admin
// the totals move with it, keeping the same % saving (see tierTotal). At
// `base` they are exactly the figures listed. The results are read by:
//   - the cart / standard checkout / COD   (cartController.summarise)
//   - Razorpay Magic Checkout               (checkoutController.createMagicOrder)
//   - the product pages' plan cards         (storefrontController → bundlePrice)
// so what a plan card promises is exactly what every payment path charges.
//
// Set 2026-12-09 from the owner's price list (60 days = 2 packs, 90 days = 3):
//   Iron+       60d ₹2,660  90d ₹3,780   (₹1,410 a pack since 2026-12-09; was ₹1,400)
//   Joint Max   60d ₹2,565  90d ₹3,645   (₹1,350 a pack)
//   EnergyOne+  60d ₹2,280  90d ₹3,240   (₹1,200 a pack)
const BUNDLE_PRICES = {
  'advanced-iron':      { base: 141000, packs: { 2: 266000, 3: 378000 } },
  'joint-max':          { base: 135000, packs: { 2: 256500, 3: 364500 } },
  'advanced-energyone': { base: 120000, packs: { 2: 228000, 3: 324000 } },
};

// Plan total for `size` packs at the current unit price. Rounded to whole
// rupees that also divide evenly by `size` in paise, so Magic Checkout's
// per-pack price adds up to exactly what the plan card shows.
function tierTotal(bundle, size, unit) {
  const step = 100 % size === 0 ? 100 : 100 * size;
  const total = bundle.packs[size] * (unit / bundle.base);
  return Math.round(total / step) * step || unit * size;
}

// Cheapest total for `qty` packs of `product`, combining single packs with the
// plan tiers. 2 → the 60-day price, 3 → the 90-day price, 4 → 90-day + one
// pack, 5 → 90-day + 60-day, and so on, so buying more never costs more per
// pack than a smaller plan. Never more than unit price × qty, so a later
// price cut can't leave a "bundle" dearer than buying singly.
function lineTotal(product, qty) {
  const unit = product.priceInPaise;
  const q = Math.max(0, Math.floor(qty));
  const bundle = BUNDLE_PRICES[product.slug];
  if (!bundle || q < 2) return unit * q;
  const tiers = Object.keys(bundle.packs).map((k) => [Number(k), tierTotal(bundle, Number(k), unit)]);
  const best = [0];
  for (let n = 1; n <= q; n++) {
    let b = best[n - 1] + unit;
    for (const [size, total] of tiers) {
      if (size <= n) b = Math.min(b, best[n - size] + total);
    }
    best[n] = b;
  }
  return Math.min(best[q], unit * q);
}

module.exports = { BUNDLE_PRICES, lineTotal };
