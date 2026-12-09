const prisma = require('../config/db');
const { hasPriorOrder, FIRST_ORDER_MESSAGE } = require('../services/firstOrder');
const { notWithdrawn, isWithdrawn, sellable } = require('../config/withdrawn');
const bundles = require('../config/bundles');

async function loadCart(req) {
  if (req.user) {
    const items = await prisma.cartItem.findMany({
      where: { userId: req.user.id },
      include: { product: { include: { images: { take: 1, orderBy: { sortOrder: 'asc' } } } } },
      orderBy: { createdAt: 'asc' },
    });
    return items
      .filter((i) => sellable(i.product))
      .map((i) => ({
        productId: i.productId,
        product: i.product,
        quantity: i.quantity,
        subtotalInPaise: i.quantity * i.product.priceInPaise,
      }));
  }
  const guest = req.session.guestCart || [];
  if (!guest.length) return [];
  const products = await prisma.product.findMany({
    where: { id: { in: guest.map((g) => g.productId) }, active: true, ...notWithdrawn },
    include: { images: { take: 1, orderBy: { sortOrder: 'asc' } } },
  });
  const byId = Object.fromEntries(products.map((p) => [p.id, p]));
  return guest
    .filter((g) => byId[g.productId])
    .map((g) => ({
      productId: g.productId,
      product: byId[g.productId],
      quantity: g.quantity,
      subtotalInPaise: g.quantity * byId[g.productId].priceInPaise,
    }));
}

// ---- Stock guard ------------------------------------------------------
// The cart used to accept any quantity up to 99 regardless of what was on
// hand, and both order paths then decremented blindly. Ordering 7 units of a
// product with 2 in stock produced a CONFIRMED order and a stock level of -5:
// money taken (or COD promised) for something that cannot ship.
//
// Two layers, because they fail differently. The cart clamps so the customer
// sees the real limit while they shop; order creation re-checks against the
// live figure, which is the only number that actually commits us -- and which
// also closes a direct POST to /checkout/cod that never touched the cart UI.
const MAX_LINE_QTY = 99;

const availableFor = (product) => Math.max(0, Number(product && product.stock) || 0);

// Target quantity for one line, honouring both the per-line cap and real stock.
const clampQty = (product, desired) =>
  Math.min(MAX_LINE_QTY, availableFor(product), Math.max(0, desired));

// Every cart line that cannot be filled from current stock.
function stockProblems(items) {
  return items
    .filter((it) => it.quantity > availableFor(it.product))
    .map((it) => ({ name: it.product.name, wanted: it.quantity, available: availableFor(it.product) }));
}

// One sentence the customer can act on.
function stockMessage(problems) {
  return problems
    .map((p) => (p.available === 0
      ? `${p.name} is out of stock.`
      : `Only ${p.available} \u00d7 ${p.name} left in stock (you asked for ${p.wanted}).`))
    .join(' ');
}

function computeDiscount(coupon, subtotal) {
  if (!coupon || !coupon.active) return 0;
  if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) return 0;
  if (coupon.minSubtotal && subtotal < coupon.minSubtotal) return 0;
  if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) return 0;
  if (coupon.type === 'FIXED') return Math.min(subtotal, coupon.value);
  if (coupon.type === 'PERCENT') return Math.floor((subtotal * coupon.value) / 100);
  return 0;
}

// Coupons are taken on Razorpay's payment screen only (Magic Checkout asks
// /checkout/promotions), so the website itself no longer applies codes. Set
// to true to bring back the cart / checkout coupon box flow.
const SITE_COUPONS = false;

async function resolveSessionCoupon(req) {
  if (!SITE_COUPONS) {
    // Drop any code a session picked up before this was switched off.
    if (req.session?.couponCode) delete req.session.couponCode;
    return null;
  }
  const code = req.session?.couponCode;
  if (!code) return null;
  const coupon = await prisma.coupon.findUnique({ where: { code } });
  if (!coupon) {
    delete req.session.couponCode;
    return null;
  }
  return coupon;
}

// Multi-pack plan pricing (60 days = 2 packs, 90 days = 3). The tiers live in
// config/bundles.js, shared with Magic Checkout and the product pages. The
// saving is applied as a real discount (its own line in the cart, and it
// flows to the order and payment total), so a plan card's price is exactly
// what the customer is charged.
function computeBundleDiscount(items) {
  let d = 0;
  for (const it of items) {
    if (!it.product) continue;
    const gross = it.quantity * it.product.priceInPaise;
    d += Math.max(0, gross - bundles.lineTotal(it.product, it.quantity));
  }
  return d;
}

// Flat-rate shipping — the single source of truth. /checkout/shipping-info
// quotes Razorpay Magic Checkout from this same function, so the fee shown
// mid-checkout can never drift from what the cart actually charges.
const FREE_SHIP_THRESHOLD = 99900;      // Rs999 — the old paid-shipping cutoff
// Shipping is currently FREE on every order. Set this back to 4900 (Rs49) to
// restore the "free over Rs999, otherwise Rs49" rule — shippingFor already
// honours the threshold, so that one number is the only change needed.
const FLAT_SHIPPING_IN_PAISE = 0;
function shippingFor(subtotal) {
  return subtotal >= FREE_SHIP_THRESHOLD ? 0 : FLAT_SHIPPING_IN_PAISE;
}

function summarise(items, coupon) {
  const subtotal = items.reduce((n, it) => n + it.subtotalInPaise, 0);
  const shipping = shippingFor(subtotal);
  const couponDiscount = computeDiscount(coupon, subtotal);
  const bundleDiscount = computeBundleDiscount(items);
  const discount = couponDiscount + bundleDiscount;
  const total = Math.max(0, subtotal + shipping - discount);
  const itemCount = items.reduce((n, it) => n + it.quantity, 0);
  return {
    subtotalInPaise: subtotal,
    shippingInPaise: shipping,
    discountInPaise: discount,
    // the two parts of discountInPaise, for display
    bundleDiscountInPaise: bundleDiscount,
    couponDiscountInPaise: couponDiscount,
    totalInPaise: total,
    itemCount,
  };
}

exports.loadCart = loadCart;
exports.summarise = summarise;
exports.resolveSessionCoupon = resolveSessionCoupon;
exports.computeDiscount = computeDiscount;
exports.shippingFor = shippingFor;
exports.stockProblems = stockProblems;
exports.stockMessage = stockMessage;
exports.availableFor = availableFor;
exports.FREE_SHIP_THRESHOLD = FREE_SHIP_THRESHOLD;

// ---- Mini-cart (slide-out drawer) JSON API ---------------------------------

// Everything the drawer needs to render itself, in one payload.
async function cartPayload(req) {
  const items = await loadCart(req);
  const coupon = await resolveSessionCoupon(req);
  const totals = summarise(items, coupon);
  return {
    ok: true,
    cartCount: totals.itemCount,
    items: items.map((it) => ({
      productId: it.productId,
      slug: it.product.slug,
      name: it.product.name,
      image: it.product.images && it.product.images[0] ? it.product.images[0].url : null,
      priceInPaise: it.product.priceInPaise,
      quantity: it.quantity,
      subtotalInPaise: it.subtotalInPaise,
    })),
    totals,
    freeShipThreshold: FREE_SHIP_THRESHOLD,
    // Nothing left to unlock once shipping is already free, so the drawer
    // stops telling people to add more to earn it.
    freeShipRemaining: shippingFor(totals.subtotalInPaise) === 0
      ? 0
      : Math.max(0, FREE_SHIP_THRESHOLD - totals.subtotalInPaise),
  };
}

// The drawer sends X-Requested-With: XMLHttpRequest (→ req.xhr) + Accept JSON.
function wantsCartJson(req) {
  return req.xhr && !!req.accepts('json');
}

// GET /cart/data — current cart as JSON (used to hydrate the drawer on open).
exports.json = async (req, res, next) => {
  try {
    res.json(await cartPayload(req));
  } catch (err) {
    next(err);
  }
};

// Merge a guest's session cart into a freshly-logged-in user's database cart.
// Called from authController.login + authController.register so items added
// while logged-out aren't stranded after sign-in.
//
// IMPORTANT: passport 0.7's req.logIn regenerates the session, which wipes
// req.session.guestCart BEFORE this runs. So the caller must capture the cart
// array *before* req.logIn and pass it in here — we no longer read it back off
// the (now-empty) session.
async function mergeGuestCart(userId, guestCart) {
  const guest = Array.isArray(guestCart) ? guestCart : [];
  if (!guest.length) return;
  for (const g of guest) {
    try {
      await prisma.cartItem.upsert({
        where: { userId_productId: { userId, productId: g.productId } },
        update: { quantity: { increment: g.quantity } },
        create: { userId, productId: g.productId, quantity: g.quantity },
      });
    } catch (_) { /* product deleted while in session — skip silently */ }
  }
}
exports.mergeGuestCart = mergeGuestCart;

exports.view = async (req, res, next) => {
  try {
    const items = await loadCart(req);
    const coupon = await resolveSessionCoupon(req);
    const totals = summarise(items, coupon);
    res.render('pages/cart', { title: 'Your cart', items, totals, coupon });
  } catch (err) {
    next(err);
  }
};

exports.add = async (req, res, next) => {
  try {
    const { productId, quantity = 1 } = req.body;
    const qty = Math.max(1, Math.min(99, parseInt(quantity, 10) || 1));
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product || !product.active || isWithdrawn(product)) {
      return res.status(404).json({ error: 'Product not found' });
    }

    // Refuse outright when there is nothing to sell, rather than parking an
    // unfillable line in the cart for the customer to discover at checkout.
    if (availableFor(product) < 1) {
      if (wantsCartJson(req)) {
        return res.status(409).json({ error: `${product.name} is out of stock.` });
      }
      req.flash('error', `${product.name} is out of stock.`);
      return res.redirect('/cart');
    }

    // Work out the absolute target quantity rather than blind-incrementing:
    // an increment cannot be clamped, so repeated adds walked past stock.
    let wanted = qty;
    let target = qty;
    if (req.user) {
      const existing = await prisma.cartItem.findUnique({
        where: { userId_productId: { userId: req.user.id, productId } },
        select: { quantity: true },
      });
      wanted = (existing ? existing.quantity : 0) + qty;
      target = clampQty(product, wanted);
      await prisma.cartItem.upsert({
        where: { userId_productId: { userId: req.user.id, productId } },
        update: { quantity: target },
        create: { userId: req.user.id, productId, quantity: target },
      });
    } else {
      req.session.guestCart = req.session.guestCart || [];
      const existing = req.session.guestCart.find((g) => g.productId === productId);
      wanted = (existing ? existing.quantity : 0) + qty;
      target = clampQty(product, wanted);
      if (existing) existing.quantity = target;
      else req.session.guestCart.push({ productId, quantity: target });
    }

    if (wantsCartJson(req)) {
      const payload = await cartPayload(req);
      if (target < wanted) {
        payload.notice = `Only ${target} \u00d7 ${product.name} in stock \u2014 your cart was set to ${target}.`;
      }
      return res.json(payload);
    }
    if (target < wanted) {
      req.flash('info', `Only ${target} \u00d7 ${product.name} in stock \u2014 your cart was set to ${target}.`);
    } else {
      req.flash('success', `${product.name} added to cart.`);
    }
    const ref = req.get('Referer') || '';
    const host = req.get('Host') || '';
    const sameHost = ref && new URL(ref, `http://${host}`).host === host;
    res.redirect(sameHost ? ref : '/cart');
  } catch (err) {
    next(err);
  }
};

// "Buy now" shortcut: identical to .add but skips the cart page and goes
// straight to /checkout. For guests, sets returnTo so they land on
// /checkout after sign-in (cart preserved by mergeGuestCart).
exports.buyNow = async (req, res, next) => {
  try {
    const { productId, quantity = 1 } = req.body;
    const qty = Math.max(1, Math.min(99, parseInt(quantity, 10) || 1));
    const product = await prisma.product.findUnique({ where: { id: productId } });
    if (!product || !product.active || isWithdrawn(product)) {
      req.flash('error', 'Product not found.');
      return res.redirect('/shop');
    }
    if (availableFor(product) < 1) {
      req.flash('error', `${product.name} is out of stock.`);
      return res.redirect('/cart');
    }
    if (req.user) {
      const existing = await prisma.cartItem.findUnique({
        where: { userId_productId: { userId: req.user.id, productId } },
        select: { quantity: true },
      });
      const target = clampQty(product, (existing ? existing.quantity : 0) + qty);
      await prisma.cartItem.upsert({
        where: { userId_productId: { userId: req.user.id, productId } },
        update: { quantity: target },
        create: { userId: req.user.id, productId, quantity: target },
      });
      return res.redirect('/checkout');
    }
    // Guest: keep the item in the session cart and go straight to checkout.
    // Guest checkout is supported, so we no longer bounce them to /login.
    req.session.guestCart = req.session.guestCart || [];
    const existing = req.session.guestCart.find((g) => g.productId === productId);
    const target = clampQty(product, (existing ? existing.quantity : 0) + qty);
    if (existing) existing.quantity = target;
    else req.session.guestCart.push({ productId, quantity: target });
    res.redirect('/checkout');
  } catch (err) { next(err); }
};

exports.update = async (req, res, next) => {
  try {
    const { productId } = req.params;
    let qty = Math.max(0, Math.min(99, parseInt(req.body.quantity, 10) || 0));
    // Typing a quantity straight into the cart bypassed add()'s clamp, so the
    // live figure is re-applied here too.
    if (qty > 0) {
      const product = await prisma.product.findUnique({
        where: { id: productId },
        select: { name: true, stock: true },
      });
      if (product) {
        const target = clampQty(product, qty);
        if (target < qty) {
          req.flash('info', `Only ${target} \u00d7 ${product.name} in stock \u2014 quantity set to ${target}.`);
          qty = target;
        }
      }
    }
    if (req.user) {
      if (qty === 0) {
        await prisma.cartItem.deleteMany({ where: { userId: req.user.id, productId } });
      } else {
        await prisma.cartItem.upsert({
          where: { userId_productId: { userId: req.user.id, productId } },
          update: { quantity: qty },
          create: { userId: req.user.id, productId, quantity: qty },
        });
      }
    } else {
      req.session.guestCart = (req.session.guestCart || []).filter((g) => g.productId !== productId);
      if (qty > 0) req.session.guestCart.push({ productId, quantity: qty });
    }
    if (wantsCartJson(req)) {
      return res.json(await cartPayload(req));
    }
    res.redirect('/cart');
  } catch (err) {
    next(err);
  }
};

exports.remove = async (req, res, next) => {
  try {
    const { productId } = req.params;
    if (req.user) {
      await prisma.cartItem.deleteMany({ where: { userId: req.user.id, productId } });
    } else {
      req.session.guestCart = (req.session.guestCart || []).filter((g) => g.productId !== productId);
    }
    if (wantsCartJson(req)) {
      return res.json(await cartPayload(req));
    }
    res.redirect('/cart');
  } catch (err) {
    next(err);
  }
};

// The coupon box sits on both the cart and the checkout page; send the buyer
// back to whichever one they used. Only these two — never an arbitrary URL.
const couponReturn = (req) => (req.body.next === '/checkout' ? '/checkout' : '/cart');

exports.applyCoupon = async (req, res, next) => {
  try {
    if (!SITE_COUPONS) {
      req.flash('info', 'Coupon codes are applied on the payment screen at checkout.');
      return res.redirect(couponReturn(req));
    }
    const code = String(req.body.code || '').trim().toUpperCase();
    if (!code) {
      req.flash('error', 'Enter a coupon code.');
      return res.redirect(couponReturn(req));
    }
    const coupon = await prisma.coupon.findUnique({ where: { code } });
    if (!coupon || !coupon.active) {
      req.flash('error', `Coupon "${code}" is not valid.`);
      return res.redirect(couponReturn(req));
    }
    if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
      req.flash('error', `Coupon "${code}" has expired.`);
      return res.redirect(couponReturn(req));
    }
    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
      req.flash('error', `Coupon "${code}" has reached its usage limit.`);
      return res.redirect(couponReturn(req));
    }
    // Validate min subtotal against current cart
    const items = await loadCart(req);
    const subtotal = items.reduce((n, it) => n + it.subtotalInPaise, 0);
    if (coupon.minSubtotal && subtotal < coupon.minSubtotal) {
      req.flash(
        'error',
        `Coupon "${code}" needs a minimum subtotal of ₹${(coupon.minSubtotal / 100).toFixed(0)}.`
      );
      return res.redirect(couponReturn(req));
    }
    // First-order coupons: a signed-in repeat customer is told now. Guests are
    // checked against their email / phone when they place the order.
    if (coupon.firstOrderOnly && req.user) {
      const prior = await hasPriorOrder({ userId: req.user.id, email: req.user.email, phone: req.user.phone });
      if (prior) {
        req.flash('error', FIRST_ORDER_MESSAGE(coupon.code));
        return res.redirect(couponReturn(req));
      }
    }
    req.session.couponCode = coupon.code;
    req.flash('success', `Coupon "${code}" applied.`);
    res.redirect(couponReturn(req));
  } catch (err) {
    next(err);
  }
};

exports.removeCoupon = (req, res) => {
  delete req.session.couponCode;
  req.flash('success', 'Coupon removed.');
  res.redirect(couponReturn(req));
};
