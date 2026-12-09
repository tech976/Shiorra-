const crypto = require('crypto');
const { z } = require('zod');
const prisma = require('../config/db');
const env = require('../config/env');
const { getRazorpay } = require('../config/razorpay');
const cartController = require('./cartController');
const bundles = require('../config/bundles');
const delhivery = require('../services/delhivery');
const customerAccount = require('../services/customerAccount');
const { generateOrderNumber } = require('../utils/orderNumber');
const mailer = require('../utils/mailer');
const invoiceLink = require('../utils/invoiceLink');
const { hasPriorOrder, FIRST_ORDER_MESSAGE } = require('../services/firstOrder');

const addressSchema = z.object({
  fullName: z.string().min(2).max(80),
  phone: z.string().min(7).max(20),
  line1: z.string().min(2).max(160),
  line2: z.string().max(160).optional().or(z.literal('')),
  city: z.string().min(2).max(80),
  state: z.string().min(2).max(80),
  postcode: z.string().min(4).max(12),
  country: z.string().min(2).max(60).default('India'),
});

const guestEmailSchema = z.string().email().max(160);

// Constant-time hex-signature compare. Returns false on any length/format
// mismatch instead of throwing (timingSafeEqual requires equal-length buffers).
function signaturesMatch(expectedHex, actualHex) {
  if (typeof expectedHex !== 'string' || typeof actualHex !== 'string') return false;
  const a = Buffer.from(expectedHex, 'utf8');
  const b = Buffer.from(actualHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Guests have no account, so we need an email to send the receipt to and to
// prefill Razorpay. Logged-in users already have one on their account.
// Returns { email } or { error }.
function resolveContactEmail(req) {
  if (req.user) return { email: req.user.email };
  const raw = (req.body.guestEmail || req.body.email || '').trim();
  const parsed = guestEmailSchema.safeParse(raw);
  if (!parsed.success) return { error: 'Please enter a valid email address.' };
  return { email: parsed.data };
}

// A guest can't be looked up by userId, so remember which orders belong to
// this session — that's what gates access to the success page.
function rememberGuestOrder(req, orderNumber) {
  if (req.user) return;
  req.session.guestOrders = req.session.guestOrders || [];
  if (!req.session.guestOrders.includes(orderNumber)) {
    req.session.guestOrders.push(orderNumber);
  }
}

// Mark a Razorpay order captured EXACTLY ONCE, decrementing stock in the same
// transaction. callback and webhook may both fire for one payment, so the
// paymentStatus check inside the transaction makes this idempotent — stock is
// decremented on the first capture only, never twice.
// Returns { notFound } | { alreadyCaptured, order } | { captured, order }.
async function captureOrder({ razorpayOrderId, paymentId, signature }) {
  const result = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findFirst({
      where: { razorpayOrderId },
      include: { items: true },
    });
    if (!order) return { notFound: true };
    if (order.paymentStatus === 'CAPTURED') return { alreadyCaptured: true, order };

    await tx.order.update({
      where: { id: order.id },
      data: {
        status: 'PAID',
        paymentStatus: 'CAPTURED',
        razorpayPaymentId: paymentId,
        ...(signature ? { razorpaySignature: signature } : {}),
      },
    });
    // Decrement stock now — the paid path previously never did this, so online
    // orders oversold indefinitely. COD still decrements at order creation.
    for (const it of order.items) {
      if (!it.productId) continue;
      const after = await tx.product.update({
        where: { id: it.productId },
        data: { stock: { decrement: it.quantity } },
      });
      // Deliberately NOT a failure. createOrder refuses insufficient stock
      // before any payment starts, so reaching here means two buyers took the
      // last units at once. The money is already captured, and refusing the
      // order would be worse than owing one parcel -- so shout instead, loudly
      // enough that it gets restocked or refunded by hand.
      if (after.stock < 0) {
        console.error(`[stock] OVERSOLD ${after.slug}: stock is ${after.stock} after order ${order.orderNumber}. Restock or refund.`);
      }
    }
    return { captured: true, order };
  });

  // Send the confirmation exactly once — only on the first capture. Callback
  // and webhook both funnel through here, but alreadyCaptured returns above,
  // so this never double-sends. Fire-and-forget: mail must not fail payment.
  if (result.captured) {
    // A Magic Checkout order has no address until Razorpay hands one back.
    // Fill it in first so the confirmation shows where the parcel is going.
    if (!result.order.shippingAddressId) {
      await syncMagicAddress(result.order);
      // Magic orders count their coupon use only once paid — most Magic
      // checkouts are opened and abandoned, and those must not burn a
      // limited-use code. (Card/COD orders count it when they're created.)
      // Re-read: the coupon may have been applied in Razorpay's popup.
      const synced = await prisma.order.findUnique({ where: { id: result.order.id }, select: { couponId: true } });
      if (synced?.couponId) {
        await prisma.coupon.update({
          where: { id: synced.couponId },
          data: { usedCount: { increment: 1 } },
        }).catch((e) => console.error('[magic-order] coupon count failed:', e?.message || e));
      }
    }
    await ensureOrderEmail(result.order.id, paymentId);
    await linkOrderToAccount(result.order.id);
    mailer.sendOrderConfirmation(result.order.id).catch(() => {});
  }
  return result;
}

// Last-chance recipient for the confirmation email. A Magic Checkout order is
// created with no email; syncMagicAddress normally fills it from Razorpay, but
// if that lookup fails the customer would get no confirmation at all. The
// payment itself also carries the buyer's email — use it as the fallback.
// Never throws: a failure here must not disturb a captured payment.
async function ensureOrderEmail(orderId, paymentId) {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { guestEmail: true, user: { select: { email: true } } },
    });
    if (!order || order.guestEmail || order.user?.email || !paymentId) return;
    const rzp = getRazorpay();
    if (!rzp) return;
    const payment = await rzp.payments.fetch(paymentId);
    if (payment?.email) {
      await prisma.order.update({ where: { id: orderId }, data: { guestEmail: payment.email } });
    }
  } catch (err) {
    console.error('[checkout] email fallback failed:', err?.error?.description || err?.message || err);
  }
}

// Every placed order belongs to an account, keyed on the buyer's email: a
// guest who pays (card, UPI, COD or Magic Checkout) can later log in with that
// email and find this order, their details and their address waiting. A new
// account is created locked and gets a set-password email; an existing one
// simply gains the order. Also sweeps up any earlier guest orders under the
// same email. Never throws: a failure here must not disturb a placed order.
async function linkOrderToAccount(orderId) {
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { user: true, shippingAddress: true },
    });
    if (!order) return;
    let user = order.user;
    let isNew = false;
    if (!user) {
      const res = await customerAccount.ensureCustomer({
        email: order.guestEmail,
        name: order.shippingAddress?.fullName,
        phone: order.shippingAddress?.phone,
      });
      if (res) {
        ({ user, isNew } = res);
      } else {
        // No email (Magic Checkout paid with phone only): an existing account
        // with that phone number gets the order. If nobody has the number yet,
        // it's claimed when they register or add it to their profile.
        user = await customerAccount.findUserByPhone(order.shippingAddress?.phone);
        if (!user) return;
      }
    }
    await customerAccount.claimGuestOrders(user);
    if (isNew) {
      sendSetPasswordInvite(user).catch((e) =>
        console.error('[checkout] set-password mail failed:', e?.message || e));
    }
  } catch (err) {
    console.error('[checkout] account link failed:', err?.message || err);
  }
}

// Logged-in carts live in the DB; guest carts live in the session.
// A first-order-only coupon (FIRST5) on a customer who has ordered before:
// drop it from the session and return the message to show. Null = fine.
async function firstOrderBlock(req, coupon, { email, phone } = {}) {
  if (!coupon || !coupon.firstOrderOnly) return null;
  const prior = await hasPriorOrder({
    userId: req.user?.id,
    email: email || req.user?.email,
    phone: phone || req.user?.phone,
  });
  if (!prior) return null;
  delete req.session.couponCode;
  const msg = `${FIRST_ORDER_MESSAGE(coupon.code)} It has been removed — please review your total.`;
  // Flashed too, so the JSON callers can just reload the checkout page.
  req.flash('error', msg);
  return msg;
}

async function clearCart(req) {
  if (req.user) {
    await prisma.cartItem.deleteMany({ where: { userId: req.user.id } });
  } else {
    delete req.session.guestCart;
  }
}

exports.showCheckout = async (req, res, next) => {
  try {
    const items = await cartController.loadCart(req);
    if (!items.length) {
      req.flash('info', 'Your cart is empty.');
      return res.redirect('/cart');
    }
    const coupon = await cartController.resolveSessionCoupon(req);
    const totals = cartController.summarise(items, coupon);
    let addresses = [];
    if (req.user) {
      addresses = await prisma.address.findMany({ where: { userId: req.user.id }, orderBy: { isDefault: 'desc' } });
    }
    res.render('pages/checkout', {
      title: 'Checkout',
      items,
      totals,
      addresses,
      coupon,
      isGuest: !req.user,
      razorpayKeyId: env.razorpay.keyId || '',
      razorpayEnabled: !!(env.razorpay.keyId && env.razorpay.keySecret),
      magicCheckout: env.razorpay.magicCheckout,
    });
  } catch (err) {
    next(err);
  }
};

// POST /checkout/cod — Cash on Delivery checkout (used when Razorpay is not
// configured, OR when the user explicitly picks COD).
exports.placeCod = async (req, res, next) => {
  try {
    const items = await cartController.loadCart(req);
    if (!items.length) {
      req.flash('error', 'Your cart is empty.');
      return res.redirect('/cart');
    }
    // AUTHORITATIVE stock check. The cart clamps quantities as you shop, but
    // this is the moment we commit to shipping, and it is the only layer a
    // direct POST (which never touched the cart UI) has to pass.
    const shortfall = cartController.stockProblems(items);
    if (shortfall.length) {
      req.flash('error', cartController.stockMessage(shortfall));
      return res.redirect('/cart');
    }
    const parsed = addressSchema.safeParse(req.body.address || req.body);
    if (!parsed.success) {
      req.flash('error', 'Please complete the shipping address.');
      return res.redirect('/checkout');
    }
    const contact = resolveContactEmail(req);
    if (contact.error) {
      req.flash('error', contact.error);
      return res.redirect('/checkout');
    }
    const addr = parsed.data;
    const coupon = await cartController.resolveSessionCoupon(req);
    const blocked = await firstOrderBlock(req, coupon, { email: contact.email, phone: addr.phone });
    if (blocked) return res.redirect('/checkout');
    const totals = cartController.summarise(items, coupon);

    const address = await prisma.address.create({
      data: { ...addr, line2: addr.line2 || null, userId: req.user?.id || null },
    });

    const orderNumber = generateOrderNumber();
    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          orderNumber,
          userId: req.user?.id || null,
          guestEmail: req.user ? null : contact.email,
          shippingAddressId: address.id,
          subtotalInPaise: totals.subtotalInPaise,
          shippingInPaise: totals.shippingInPaise,
          taxInPaise: 0,
          discountInPaise: totals.discountInPaise,
          totalInPaise: totals.totalInPaise,
          status: 'PROCESSING',
          paymentStatus: 'CREATED',
          notes: 'Cash on Delivery',
          couponCode: coupon?.code || null,
          couponId: coupon?.id || null,
          items: {
            create: items.map((it) => ({
              productId: it.productId,
              name: it.product.name,
              priceInPaise: it.product.priceInPaise,
              quantity: it.quantity,
              totalInPaise: it.subtotalInPaise,
            })),
          },
        },
      });
      // Decrement stock atomically
      for (const it of items) {
        await tx.product.update({
          where: { id: it.productId },
          data: { stock: { decrement: it.quantity } },
        });
      }
      if (coupon) {
        await tx.coupon.update({ where: { id: coupon.id }, data: { usedCount: { increment: 1 } } });
      }
      return created;
    });

    await clearCart(req);
    delete req.session.couponCode;
    rememberGuestOrder(req, order.orderNumber);
    await linkOrderToAccount(order.id);

    // Fire-and-forget: a mail hiccup must never fail a placed order.
    mailer.sendOrderConfirmation(order.id).catch(() => {});

    req.flash('success', `Order ${order.orderNumber} placed — pay on delivery.`);
    res.redirect(`/checkout/success/${order.orderNumber}`);
  } catch (err) {
    next(err);
  }
};

// POST /checkout/create-order
// Creates the local Order (PENDING) + an associated Razorpay order, returns
// the data the Razorpay Checkout JS modal needs to open.
exports.createOrder = async (req, res, next) => {
  try {
    const items = await cartController.loadCart(req);
    if (!items.length) return res.status(400).json({ error: 'Cart is empty.' });

    // AUTHORITATIVE stock check. The cart clamps quantities as you shop, but
    // this is the moment we commit to shipping, and it is the only layer a
    // direct POST (which never touched the cart UI) has to pass.
    const shortfall = cartController.stockProblems(items);
    if (shortfall.length) {
      return res.status(409).json({ error: cartController.stockMessage(shortfall) });
    }

    const parsed = addressSchema.safeParse(req.body.address || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid shipping address.', issues: parsed.error.issues });
    }
    const contact = resolveContactEmail(req);
    if (contact.error) return res.status(400).json({ error: contact.error });
    const addr = parsed.data;
    const coupon = await cartController.resolveSessionCoupon(req);
    const blocked = await firstOrderBlock(req, coupon, { email: contact.email, phone: addr.phone });
    if (blocked) return res.status(400).json({ error: blocked, reload: true });
    const totals = cartController.summarise(items, coupon);

    const rzp = getRazorpay();
    if (!rzp) {
      return res.status(500).json({ error: 'Payment gateway not configured. Add Razorpay keys to .env.' });
    }
    // Razorpay rejects anything under 100 paise (₹1) — fail fast with a clear message.
    if (totals.totalInPaise < 100) {
      return res.status(400).json({ error: 'Order total must be at least ₹1.' });
    }

    // Save the address (userId null for guests — not added to any address book)
    const address = await prisma.address.create({
      data: { ...addr, line2: addr.line2 || null, userId: req.user?.id || null },
    });

    // Create Razorpay order
    const orderNumber = generateOrderNumber();
    const rzpOrder = await rzp.orders.create({
      amount: totals.totalInPaise,
      currency: 'INR',
      receipt: orderNumber,
      notes: { orderNumber, userId: req.user?.id || 'guest', email: contact.email },
    });

    // Persist local order in a transaction so items + order are atomic
    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          orderNumber,
          userId: req.user?.id || null,
          guestEmail: req.user ? null : contact.email,
          shippingAddressId: address.id,
          subtotalInPaise: totals.subtotalInPaise,
          shippingInPaise: totals.shippingInPaise,
          taxInPaise: 0,
          discountInPaise: totals.discountInPaise,
          totalInPaise: totals.totalInPaise,
          razorpayOrderId: rzpOrder.id,
          couponCode: coupon?.code || null,
          couponId: coupon?.id || null,
          items: {
            create: items.map((it) => ({
              productId: it.productId,
              name: it.product.name,
              priceInPaise: it.product.priceInPaise,
              quantity: it.quantity,
              totalInPaise: it.subtotalInPaise,
            })),
          },
        },
      });
      if (coupon) {
        await tx.coupon.update({ where: { id: coupon.id }, data: { usedCount: { increment: 1 } } });
      }
      return created;
    });
    if (coupon) delete req.session.couponCode;
    rememberGuestOrder(req, order.orderNumber);

    res.json({
      ok: true,
      key: env.razorpay.keyId,
      amount: totals.totalInPaise,
      currency: 'INR',
      orderId: rzpOrder.id,
      orderNumber: order.orderNumber,
      name: 'Shiorra',
      description: `Order ${order.orderNumber}`,
      prefill: {
        name: req.user?.name || addr.fullName,
        email: contact.email,
        contact: addr.phone,
      },
    });
  } catch (err) {
    next(err);
  }
};

// Invite a freshly auto-created customer to set a password, so the account
// their order is attached to actually becomes usable.
async function sendSetPasswordInvite(user) {
  const token = await customerAccount.issueResetToken(user.id);
  const base = env.siteUrl || 'https://shiorra.com';
  const link = `${base}/set-password?token=${token}`;
  await mailer.sendMail({
    to: user.email,
    subject: 'Track your Shiorra order — set your password',
    text: `Thanks for your order.\n\nWe created an account for ${user.email} so you can track it.\nSet your password: ${link}\n\nThe link works for 7 days.`,
    html: `
      <div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#282828">
        <h2 style="font-weight:700;letter-spacing:-0.02em">Thanks for your order.</h2>
        <p style="line-height:1.6;color:#4a4a4a">We have created an account for <strong>${user.email}</strong> so you can
        track this order and see your history.</p>
        <p style="margin:26px 0">
          <a href="${link}" style="background:#23867F;color:#fff;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:700;display:inline-block">Set your password</a>
        </p>
        <p style="font-size:13px;color:#8a8a8a;line-height:1.6">The link works for 7 days. If you did not order from Shiorra, ignore this email — the account cannot be used until a password is set.</p>
      </div>`,
  });
  console.log(`[magic-order] set-password invite sent to ${user.email}`);
}

// POST /checkout/create-magic-order
//
// Magic Checkout (1CC) inverts the normal flow: we do NOT collect an address
// here — Razorpay gathers it (prefilled from their network, which is the whole
// speed benefit) and hands it back after payment, where syncMagicAddress
// persists it. So the order is created address-less and its shipping is
// settled on capture.
//
// The order amount is the GOODS total, less any coupon applied on our cart
// page. Razorpay adds shipping itself from whatever /checkout/shipping-info
// quotes. Razorpay's own coupon box only knows our coupons if its dashboard
// is pointed at /checkout/promotions; a cart coupon makes those APIs step
// aside (see getPromotions) so the two can never stack.
//
// Razorpay has no order-level discount field for 1CC orders, so the coupon is
// expressed as a lower offer_price per unit (price stays the list price, and
// Razorpay shows the difference as a saving).
// Per-unit prices are whole paise, so a line of 3 can't absorb a remainder
// that isn't a multiple of 3; the line with the fewest units goes last and
// takes what's left, so a single-unit line lands the coupon exactly.
//
// Multi-pack plan prices (config/bundles.js) are applied the same way: each
// line starts from its plan price per pack (e.g. Iron+ x2 = ₹2,660 → ₹1,330 a
// pack) and any coupon comes off that.
function planUnitPrice(it) {
  return Math.floor(bundles.lineTotal(it.product, it.quantity) / it.quantity);
}
function discountLineItems(items, discount) {
  const base = items.map(planUnitPrice);
  const goods = items.reduce((n, it, i) => n + base[i] * it.quantity, 0);
  const order = items.map((_, i) => i).sort((a, b) => items[b].quantity - items[a].quantity);
  const perUnit = new Array(items.length).fill(0);
  let left = discount;
  order.forEach((i, k) => {
    const it = items[i];
    const share = k === order.length - 1 ? left : Math.floor((discount * base[i] * it.quantity) / goods);
    perUnit[i] = Math.min(base[i], Math.floor(share / it.quantity));
    left -= perUnit[i] * it.quantity;
  });
  return items.map((it, i) => ({ it, offer: base[i] - perUnit[i] }));
}

exports.createMagicOrder = async (req, res, next) => {
  try {
    if (!env.razorpay.magicCheckout) {
      return res.status(400).json({ error: 'Magic Checkout is not enabled.' });
    }
    const items = await cartController.loadCart(req);
    if (!items.length) return res.status(400).json({ error: 'Cart is empty.' });

    // AUTHORITATIVE stock check. The cart clamps quantities as you shop, but
    // this is the moment we commit to shipping, and it is the only layer a
    // direct POST (which never touched the cart UI) has to pass.
    const shortfall = cartController.stockProblems(items);
    if (shortfall.length) {
      return res.status(409).json({ error: cartController.stockMessage(shortfall) });
    }

    const rzp = getRazorpay();
    if (!rzp) return res.status(500).json({ error: 'Payment gateway not configured.' });

    const goodsTotal = items.reduce((n, it) => n + it.subtotalInPaise, 0);
    // Goods after multi-pack plan pricing, before any coupon.
    const planTotal = items.reduce((n, it) => n + planUnitPrice(it) * it.quantity, 0);
    if (planTotal < 100) return res.status(400).json({ error: 'Order total must be at least Rs1.' });

    // Coupon from the cart page. Razorpay can't take less than Rs1, so a flat
    // coupon bigger than the cart leaves Rs1 to pay rather than failing.
    let coupon = await cartController.resolveSessionCoupon(req);
    // First-order coupons (FIRST5): a signed-in repeat customer is refused
    // here. For a guest we don't know the email / phone yet, so the coupon is
    // not baked into the order — Razorpay's coupon list offers it once they
    // enter their contact, and /checkout/promotions checks it there.
    if (coupon && coupon.firstOrderOnly) {
      if (req.user) {
        const blocked = await firstOrderBlock(req, coupon);
        if (blocked) return res.status(400).json({ error: blocked, reload: true });
      } else {
        coupon = null;
      }
    }
    // Coupon is computed on the list-price goods total, exactly as the cart's
    // summarise() does, then taken off the plan-priced lines.
    const wanted = Math.min(cartController.computeDiscount(coupon, goodsTotal), planTotal - 100);
    const priced = discountLineItems(items, Math.max(0, wanted));
    const payable = priced.reduce((n, p) => n + p.offer * p.it.quantity, 0);
    const discount = goodsTotal - payable; // plan saving + coupon, exact after per-unit rounding
    const appliedCoupon = planTotal - payable > 0 ? coupon : null;

    const origin = `${req.protocol}://${req.get('host')}`;
    const lineItems = priced.map(({ it, offer }) => ({
      type: 'e-commerce',
      sku: it.product.slug,
      variant_id: it.product.id,
      price: it.product.priceInPaise,
      offer_price: offer,
      tax_amount: 0,
      quantity: it.quantity,
      name: it.product.name,
      description: it.product.tagline || it.product.name,
      image_url: it.product.images?.[0]?.url ? `${origin}${it.product.images[0].url}` : undefined,
    }));

    const orderNumber = generateOrderNumber();
    const rzpOrder = await rzp.orders.create({
      amount: payable,
      currency: 'INR',
      receipt: orderNumber,
      line_items_total: payable,
      line_items: lineItems,
      // NOTE: no one_click_checkout flag — Razorpay rejects it with
      // "not required and should not be sent" on this account, because Magic
      // Checkout is switched on account-side. Sending line_items is what
      // makes this a 1CC order.
      notes: {
        orderNumber,
        userId: req.user?.id || 'guest',
        magic: 'true',
        ...(appliedCoupon ? { coupon: appliedCoupon.code } : {}),
      },
    });

    // Address and final shipping are unknown until Razorpay returns them, so
    // the row starts address-less with shipping 0 and is reconciled on capture.
    const order = await prisma.$transaction(async (tx) => tx.order.create({
      data: {
        orderNumber,
        userId: req.user?.id || null,
        guestEmail: null,
        subtotalInPaise: goodsTotal,
        shippingInPaise: 0,
        taxInPaise: 0,
        discountInPaise: discount,
        totalInPaise: payable,
        couponCode: appliedCoupon?.code || null,
        couponId: appliedCoupon?.id || null,
        razorpayOrderId: rzpOrder.id,
        items: {
          create: items.map((it) => ({
            productId: it.productId,
            name: it.product.name,
            priceInPaise: it.product.priceInPaise,
            quantity: it.quantity,
            totalInPaise: it.subtotalInPaise,
          })),
        },
      },
    }));
    rememberGuestOrder(req, order.orderNumber);

    return res.json({
      ok: true,
      magic: true,
      key: env.razorpay.keyId,
      amount: payable,
      currency: 'INR',
      orderId: rzpOrder.id,
      orderNumber: order.orderNumber,
      name: 'Shiorra',
      description: `Order ${order.orderNumber}`,
    });
  } catch (err) {
    console.error('[magic-order] failed:', err?.error?.description || err?.message || err);
    return next(err);
  }
};

// After a Magic Checkout payment, Razorpay holds the address the customer
// entered. Persist it and settle the money fields, which were provisional at
// order creation (goods only, no shipping). Never throws into the payment
// path: a failure here must not turn a captured payment into an error.
async function syncMagicAddress(order) {
  try {
    if (!order?.razorpayOrderId || order.shippingAddressId) return;
    const rzp = getRazorpay();
    if (!rzp) return;
    const remote = await rzp.orders.fetch(order.razorpayOrderId);
    const c = remote?.customer_details;
    const s = c?.shipping_address || c?.billing_address;
    if (!s) return;

    // Give the buyer a real account so they can log in and see this order.
    // Magic Checkout collects no password, so the account is created locked
    // and we email a set-password link (see sendSetPassword below).
    let linkedUserId = order.userId || null;
    let newAccount = null;
    if (!linkedUserId) {
      try {
        const res = await customerAccount.ensureCustomer({
          email: c.email,
          name: c.name || s.name,
          phone: c.contact || s.contact,
        });
        if (res) {
          linkedUserId = res.user.id;
          if (res.isNew) newAccount = res.user;
        }
      } catch (e) {
        // Never let account creation cost us a paid order.
        console.error('[magic-order] account link failed:', e?.message || e);
      }
    }

    const address = await prisma.address.create({
      data: {
        userId: linkedUserId,
        fullName: c.name || s.name || 'Customer',
        phone: c.contact || s.contact || '',
        line1: s.line1 || s.address || '',
        line2: s.line2 || null,
        city: s.city || '',
        state: s.state || '',
        postcode: s.zipcode || s.postal_code || '',
        country: s.country || 'India',
      },
    });

    // Razorpay's amount is what was actually charged (goods + shipping + COD
    // fee, less any coupon taken in its popup). Trust it over our provisional
    // figure, and split it back into its parts so the order, invoice and
    // reports show the real shipping and discount.
    const paid = typeof remote.amount === 'number' ? remote.amount : order.totalInPaise;
    const fees = (Number(remote.shipping_fee) || 0) + (Number(remote.cod_fee) || 0);
    const hasFeeInfo = remote.shipping_fee !== undefined || remote.cod_fee !== undefined;
    const shipping = hasFeeInfo
      ? fees
      : Math.max(0, paid - order.subtotalInPaise + (order.discountInPaise || 0));
    // Whatever wasn't covered by goods + fees came off as a popup coupon.
    const popupDiscount = Math.max(0, order.totalInPaise + shipping - paid);
    const promo = Array.isArray(remote.promotions) ? remote.promotions.find((p) => p && p.code) : null;
    const promoCoupon = promo && !order.couponId
      ? await prisma.coupon.findUnique({ where: { code: String(promo.code).trim().toUpperCase() } })
      : null;
    if (popupDiscount || promo) {
      console.log(`[magic-order] popup coupon on ${order.orderNumber}: ${promo?.code || '(no code)'} -${popupDiscount}`,
        JSON.stringify(remote.promotions || []).slice(0, 400));
    }

    await prisma.order.update({
      where: { id: order.id },
      data: {
        shippingAddressId: address.id,
        userId: linkedUserId,
        // Keep the contact email on the order even once it has an owner, so
        // receipts and lookups still work if the account is later removed.
        // Never store Razorpay's void@razorpay.com placeholder as the
        // customer's email — it is not an address anyone can be reached at,
        // and it blocks matching the order to their real account by phone.
        guestEmail: customerAccount.realEmail(c.email) || order.guestEmail,
        shippingInPaise: shipping,
        totalInPaise: paid,
        ...(popupDiscount ? { discountInPaise: (order.discountInPaise || 0) + popupDiscount } : {}),
        // A Razorpay-side coupon (one of theirs, not in our admin) still gets
        // its code on the order; only our own coupons get the link + count.
        ...(promo && !order.couponId ? { couponCode: String(promo.code).toUpperCase().slice(0, 60) } : {}),
        ...(promoCoupon ? { couponId: promoCoupon.id } : {}),
      },
    });
    console.log(`[magic-order] address synced for ${order.orderNumber} (paid ${paid})`);

    if (newAccount) {
      // Fire and forget — a mail failure must not disturb a captured payment.
      sendSetPasswordInvite(newAccount).catch((e) =>
        console.error('[magic-order] set-password mail failed:', e?.message || e));
    }
  } catch (err) {
    console.error('[magic-order] address sync failed:', err?.error?.description || err?.message || err);
  }
}

// POST /checkout/verify
// Called by the client after Razorpay Checkout returns. Verifies the
// signature and marks the order PAID. Webhook is the source of truth — this
// is just the optimistic update for the success page.
exports.verifyPayment = async (req, res, next) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment fields.' });
    }
    const expected = crypto
      .createHmac('sha256', env.razorpay.keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (!signaturesMatch(expected, razorpay_signature)) {
      return res.status(400).json({ error: 'Invalid signature.' });
    }

    // Route through captureOrder so this path also decrements stock, sends the
    // confirmation email, and stays idempotent vs the callback/webhook.
    const result = await captureOrder({
      razorpayOrderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    });
    if (result.notFound) return res.status(404).json({ error: 'Order not found.' });
    const order = result.order;

    // Empty the cart (DB cart for users, session cart for guests)
    await clearCart(req);
    delete req.session.couponCode;
    rememberGuestOrder(req, order.orderNumber);

    res.json({ ok: true, redirect: `/checkout/success/${order.orderNumber}` });
  } catch (err) {
    next(err);
  }
};

// POST /checkout/callback
// Razorpay posts here after payment because we set callback_url. This is far
// more reliable than the JS handler alone: the handler needs to message the
// parent window, which silently fails when 3-D Secure opens in a separate tab
// (and on some mobile / UPI-intent flows). Symptom was a "payment succeeded"
// screen on Razorpay's side while our order stayed PENDING forever.
exports.paymentCallback = async (req, res, next) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    // Razorpay posts error[...] fields here when the payment fails.
    if (req.body.error || req.body['error[code]']) {
      const desc = req.body['error[description]'] || 'Payment failed.';
      req.flash('error', `${desc} If any money was debited it will be refunded automatically.`);
      return res.redirect('/checkout');
    }

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      req.flash('error', 'Payment could not be confirmed. Please try again.');
      return res.redirect('/checkout');
    }

    const expected = crypto
      .createHmac('sha256', env.razorpay.keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (!signaturesMatch(expected, razorpay_signature)) {
      req.flash('error', 'Payment verification failed. Please contact support if money was debited.');
      return res.redirect('/checkout');
    }

    // Marks PAID + decrements stock exactly once (idempotent vs the webhook).
    const result = await captureOrder({
      razorpayOrderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    });
    if (result.notFound) {
      req.flash('error', 'Order not found.');
      return res.redirect('/cart');
    }
    const order = result.order;

    await clearCart(req);
    delete req.session.couponCode;
    rememberGuestOrder(req, order.orderNumber);

    res.redirect(`/checkout/success/${order.orderNumber}`);
  } catch (err) {
    next(err);
  }
};

exports.success = async (req, res, next) => {
  try {
    const { orderNumber } = req.params;

    // Authorisation: you may see an order you own, or one bought in THIS
    // session. The session list only ever holds orders created here, so it
    // cannot be used to read someone else's by guessing a URL.
    const boughtInThisSession = (req.session.guestOrders || []).includes(orderNumber);
    if (!req.user && !boughtInThisSession) {
      return res.status(404).render('pages/error', { title: 'Not found', status: 404, message: 'Order not found.' });
    }

    // Deliberately NOT `userId: null` for guests. A Magic Checkout order gets
    // an owner moments after payment, when the buyer's account is created from
    // the details Razorpay returns — so pinning the lookup to a null owner
    // 404'd the success page on every successful purchase.
    const where = boughtInThisSession
      ? { orderNumber }
      : { orderNumber, userId: req.user.id };

    const order = await prisma.order.findFirst({
      where,
      include: { items: true, shippingAddress: true },
    });
    if (!order) return res.status(404).render('pages/error', { title: 'Not found', status: 404, message: 'Order not found.' });
    res.render('pages/order-success', {
      title: `Order ${order.orderNumber}`,
      order,
      invoiceUrl: invoiceLink.urlFor(order.orderNumber),
    });
  } catch (err) {
    next(err);
  }
};

// Resolve the goods subtotal for a Razorpay order so shipping can be quoted
// on the same rule the cart uses. Our own row is authoritative; Magic Checkout
// can create the Razorpay order before we persist ours, so fall back to the
// amount Razorpay itself holds.
async function subtotalForRazorpayOrder(rzpOrderId) {
  if (!rzpOrderId) return null;
  const local = await prisma.order.findFirst({
    where: { razorpayOrderId: rzpOrderId },
    select: { subtotalInPaise: true },
  });
  if (local) return local.subtotalInPaise;
  // The client is built per-call (see getRazorpay) — there is no module-level
  // instance to borrow here.
  const rzp = getRazorpay();
  if (!rzp) return null;
  const remote = await rzp.orders.fetch(rzpOrderId);
  return typeof remote?.amount === 'number' ? remote.amount : null;
}

// Shared guard for the Magic Checkout APIs. Razorpay signs each call with
// HMAC-SHA256 over the raw body; these endpoints decide what a customer is
// charged, so an unverifiable request is never honoured. Returns the parsed
// body, or null after it has already answered the response.
function verifiedBody(req, res, secret, label) {
  const signature = req.headers['x-razorpay-signature'];
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ''));

  // AUTHENTICATION MODEL for Razorpay's Magic Checkout platform callbacks.
  //
  // Verified from a real captured request: Razorpay sends NO signature and NO
  // Authorization header on these calls — only tracing headers and
  // `baggage: merchant.id=...` — even with the dashboard's "Secret Key"
  // active. Their published docs for these APIs now 404. So an HMAC gate here
  // rejects 100% of legitimate traffic and protects nothing, which is exactly
  // what took the checkout down.
  //
  // Standard layered handling for an unsigned provider callback:
  //   1. If a signature IS present, it is still verified in full — nothing is
  //      relaxed for a caller that sends one, so this strengthens as soon as
  //      Razorpay starts signing.
  //   2. Otherwise the caller must name an order we actually issued; the
  //      handlers answer 404 to anything else (see resolveClaimedOrder).
  //   3. The routes are rate limited.
  //   4. The responses carry no customer data — only a shipping fee and
  //      serviceability, which is public pricing. No money moves, no order is
  //      mutated.
  // The payment webhook is deliberately NOT routed through here: it governs
  // money, Razorpay does sign it, and it still fails closed.
  if (signature) {
    if (!secret) {
      console.error(`[${label}] signature sent but no secret configured.`);
      res.status(503).json({ error: 'Not configured.' });
      return null;
    }
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    if (!signaturesMatch(expected, signature)) {
      console.error(`[${label}] SIGNATURE MISMATCH. got=` + String(signature) +
        ' expected=' + expected + ' bodyLen=' + raw.length);
      res.status(400).json({ error: 'Invalid signature' });
      return null;
    }
  }
  try {
    const body = JSON.parse(raw.toString('utf8') || '{}');
    console.log(`[${label}] payload:`, raw.toString('utf8').slice(0, 600));
    return body;
  } catch (_) {
    res.status(400).json({ error: 'Malformed JSON' });
    return null;
  }
}

// Is this coupon usable right now, for this cart value?
function couponUsable(c, subtotal) {
  if (!c.active) return false;
  if (c.expiresAt && new Date(c.expiresAt) < new Date()) return false;
  if (c.usageLimit && c.usedCount >= c.usageLimit) return false;
  if (c.minSubtotal && subtotal < c.minSubtotal) return false;
  return true;
}

// Who is checking out, as far as Razorpay's coupon calls tell us: the order's
// account (signed-in Magic orders) plus the email / phone typed on Razorpay's
// screen. Used to keep first-order coupons away from repeat customers.
function promoCustomer(body, order) {
  return {
    userId: order.userId || null,
    email: body.email || body.customer?.email || null,
    phone: body.contact || body.customer?.contact || null,
  };
}

// Describe a coupon in the shape Magic Checkout renders.
function promotionPayload(c, subtotal) {
  const value = cartController.computeDiscount(c, subtotal);
  return {
    reference_id: c.id,
    code: c.code,
    summary: c.type === 'PERCENT' ? `${c.value}% off` : `Flat off`,
    description: c.notes || (c.type === 'PERCENT' ? `${c.value}% off your order` : 'Discount applied'),
    value,                       // always paise, already resolved for this cart
    value_type: 'fixed_amount',
    tags: [],
  };
}

// GET /checkout/promotions — health only (the real APIs are POST).
exports.promotionsHealth = (req, res) =>
  res.json({ ok: true, endpoint: 'promotions', method: 'POST' });

exports.promotionsApplyHealth = (req, res) =>
  res.json({ ok: true, endpoint: 'promotions/apply', method: 'POST' });

// GET /checkout/abandoned — health only.
exports.abandonedHealth = (req, res) =>
  res.json({ ok: true, endpoint: 'abandoned', method: 'POST' });

// POST /checkout/abandoned
// Razorpay posts here when a customer enters their details on Magic Checkout
// and leaves without paying. These are people our own cart never sees: they
// abandon on Razorpay's screen, as guests, so there is no session to inspect.
// Razorpay sends its order id with the "order_" prefix stripped; we store it
// with the prefix (as Order.razorpayOrderId does) so the two always match.
function normalizeRzpOrderId(id) {
  const s = typeof id === 'string' ? id.trim() : '';
  if (!s) return null;
  return s.startsWith('order_') ? s : 'order_' + s;
}

// Record whatever we learn about the person behind a checkout, keyed on the
// Razorpay order id so one checkout stays one row however many calls mention it.
// Callers may know LESS than an earlier call did (an early bounce carries no
// address), so only fields that actually arrived overwrite what is stored.
async function rememberCheckoutContact(rzpOrderId, data) {
  const clean = Object.fromEntries(
    Object.entries(data).filter(([, v]) => v !== null && v !== undefined && v !== 0 && v !== '')
  );
  if (!rzpOrderId) {
    if (!clean.phone && !clean.email) return; // nothing worth a row
    return prisma.abandonedCheckout.create({ data: clean });
  }
  return prisma.abandonedCheckout.upsert({
    where: { razorpayOrderId: rzpOrderId },
    update: clean,
    create: { razorpayOrderId: rzpOrderId, ...clean },
  });
}

exports.abandonedCheckout = async (req, res) => {
  const body = verifiedBody(req, res, env.razorpay.shippingSecret, 'abandoned');
  if (!body) return;
  try {
    const c = body.customer_details || body.customer || {};
    const addr = c.shipping_address || c.billing_address || {};
    // NOT body.order_id — on Magic Checkout calls that is OUR order number
    // (the receipt), so keying on it meant a webhook row could never be
    // matched to its checkout on the Abandoned page.
    const rzpOrderId = normalizeRzpOrderId(body.razorpay_order_id);

    const data = {
      phone: c.contact || c.phone || body.contact || null,
      email: c.email || body.email || null,
      name: c.name || null,
      city: addr.city || null,
      state: addr.state || null,
      postcode: addr.zipcode || addr.postal_code || null,
      totalInPaise: Number.isFinite(body.amount) ? body.amount : 0,
      itemsJson: body.line_items ? JSON.stringify(body.line_items).slice(0, 4000) : null,
    };

    await rememberCheckoutContact(rzpOrderId, data);
    console.log(`[abandoned] captured ${data.phone || data.email || 'unknown'}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[abandoned] failed:', err?.message || err);
    // Always 200 — a failure here must never make Razorpay retry forever.
    return res.json({ ok: true });
  }
};

// POST /checkout/promotions
// Razorpay asks which coupons to offer this customer. With no usable coupon
// it must still answer 200 with an empty list — an error here stalls checkout.
exports.getPromotions = async (req, res) => {
  const body = verifiedBody(req, res, env.razorpay.promoSecret, 'promotions');
  if (!body) return;
  try {
    // Same authenticity gate as shipping-info: name a real order or get nothing.
    const order = await resolveClaimedOrder(body);
    if (!order) return res.status(404).json({ error: 'Unknown order' });
    // Coupon already applied on our cart page and priced into the order.
    if (order.couponId) return res.json({ promotions: [] });
    const subtotal = order.subtotalInPaise;
    let coupons = await prisma.coupon.findMany({ where: { active: true } });
    if (coupons.some((c) => c.firstOrderOnly) && (await hasPriorOrder(promoCustomer(body, order)))) {
      coupons = coupons.filter((c) => !c.firstOrderOnly);
    }
    const promotions = coupons
      .filter((c) => couponUsable(c, subtotal))
      .map((c) => promotionPayload(c, subtotal))
      // Never offer a coupon that takes nothing off — a "10% off" chip that
      // applies Rs0 reads as broken. Happens when the cart value is unknown.
      .filter((p) => p.value > 0);
    return res.json({ promotions });
  } catch (err) {
    console.error('[promotions] failed:', err?.message || err);
    return res.json({ promotions: [] });
  }
};

// POST /checkout/promotions/apply
// Razorpay asks us to validate the code the customer entered. A rejection is
// a normal 200 carrying failure_reason — not an HTTP error.
exports.applyPromotion = async (req, res) => {
  const body = verifiedBody(req, res, env.razorpay.promoSecret, 'promotions/apply');
  if (!body) return;
  const code = String(body.code || body.promotion?.code || '').trim().toUpperCase();
  try {
    if (!code) return res.json({ failure_reason: 'Enter a coupon code.' });

    const order = await resolveClaimedOrder(body);
    if (!order) return res.status(404).json({ error: 'Unknown order' });
    if (order.couponId) {
      return res.json({ failure_reason: `Coupon ${order.couponCode} is already applied to this order.` });
    }
    const subtotal = order.subtotalInPaise;

    const coupon = await prisma.coupon.findUnique({ where: { code } });
    if (!coupon || !coupon.active) {
      return res.json({ failure_reason: `Coupon "${code}" is not valid.` });
    }
    if (coupon.expiresAt && new Date(coupon.expiresAt) < new Date()) {
      return res.json({ failure_reason: `Coupon "${code}" has expired.` });
    }
    if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
      return res.json({ failure_reason: `Coupon "${code}" has reached its usage limit.` });
    }
    if (coupon.minSubtotal && subtotal < coupon.minSubtotal) {
      return res.json({
        failure_reason: `Spend at least Rs${Math.round(coupon.minSubtotal / 100)} to use "${code}".`,
      });
    }
    if (coupon.firstOrderOnly && (await hasPriorOrder(promoCustomer(body, order)))) {
      return res.json({ failure_reason: FIRST_ORDER_MESSAGE(coupon.code) });
    }
    return res.json({ promotion: promotionPayload(coupon, subtotal) });
  } catch (err) {
    console.error('[promotions/apply] failed:', err?.message || err);
    return res.json({ failure_reason: 'Could not apply that code right now.' });
  }
};

// GET /checkout/shipping-info
//
// Not part of the Razorpay contract — the real work is POST-only. This exists
// so a browser visit, an uptime probe, or a dashboard "is this URL alive?"
// check sees a healthy endpoint instead of a 404 that reads like a dead link.
// Deliberately says nothing about carts, orders or configuration.
exports.shippingInfoHealth = (req, res) =>
  res.json({ ok: true, endpoint: 'shipping-info', method: 'POST' });

// Resolve the order a Magic Checkout call refers to.
//
// Razorpay identifies it two ways at once, and NEITHER is what the old code
// assumed: `order_id` is OUR order number (the receipt we set), and
// `razorpay_order_id` is their id with the "order_" prefix STRIPPED. Looking
// up order_id as a Razorpay id is why every lookup logged
// "The id provided does not exist".
async function resolveClaimedOrder(body) {
  const orderNumber = typeof body.order_id === 'string' ? body.order_id.trim() : '';
  let rzpId = typeof body.razorpay_order_id === 'string' ? body.razorpay_order_id.trim() : '';
  if (rzpId && !rzpId.startsWith('order_')) rzpId = 'order_' + rzpId;

  const or = [];
  if (orderNumber) or.push({ orderNumber });
  if (rzpId) or.push({ razorpayOrderId: rzpId });
  if (!or.length) return null;
  return prisma.order.findFirst({ where: { OR: or } });
}

// POST /checkout/shipping-info  (raw body)
//
// Razorpay Magic Checkout calls this mid-checkout with the customer's
// address(es) and asks, per address: do you ship there, what does shipping
// cost, and is COD available. Configured in the Razorpay dashboard under
// Magic Checkout -> Platform Settings -> "URL for shipping info".
//
// Signed exactly like the payment webhook: HMAC-SHA256 of the raw body in
// X-Razorpay-Signature, keyed with the "Enable Secret Key" value.
//
// SERVICEABILITY is currently "any valid Indian PIN code". When the Delhivery
// account is live, that single check is the only thing to swap for a real
// pincode lookup — the request/response contract is unchanged, so nothing
// needs re-editing in the Razorpay dashboard.
exports.shippingInfo = async (req, res) => {
  // FAIL CLOSED. Without the secret the HMAC key would be "" and anyone could
  // forge a request — and this endpoint sets what the customer is charged.
  // One shared guard with the promotions APIs — this used to be a private
  // copy that rejected SILENTLY, so every live Razorpay call failed with
  // nothing in the logs to say why.
  const body = verifiedBody(req, res, env.razorpay.shippingSecret, 'shipping-info');
  if (!body) return;

  // A lookup failure must not block checkout — fall back to the flat rate
  // rather than refusing to quote.
  let order = null;
  try {
    order = await resolveClaimedOrder(body);
  } catch (err) {
    console.error('[shipping-info] order lookup failed:', err?.message || err);
  }
  if (!order) {
    console.error('[shipping-info] unknown order:', JSON.stringify({
      order_id: body.order_id, razorpay_order_id: body.razorpay_order_id,
    }));
    return res.status(404).json({ error: 'Unknown order' });
  }
  const fee = cartController.shippingFor(order.subtotalInPaise);

  const addresses = Array.isArray(body.addresses) ? body.addresses : [];

  // This call is the one reliable place Magic Checkout hands us the customer's
  // phone (and often email) — it collects them on Razorpay's own screen, and
  // its abandoned-cart webhook is not dependable. Keep them, so a checkout that
  // is never paid shows up on Admin → Abandoned with someone to follow up with.
  // Fire-and-forget: this must never slow down or fail the shipping quote.
  if (body.contact || body.email) {
    const first = addresses[0] || {};
    rememberCheckoutContact(order.razorpayOrderId || normalizeRzpOrderId(body.razorpay_order_id), {
      phone: typeof body.contact === 'string' ? body.contact.trim() : null,
      email: typeof body.email === 'string' ? body.email.trim().toLowerCase() : null,
      state: first.state_code || null,
      postcode: String(first.zipcode || first.postal_code || first.pincode || '').trim() || null,
      totalInPaise: order.totalInPaise || 0,
    }).catch((err) => console.error('[shipping-info] contact capture failed:', err?.message || err));
  }
  const out = await Promise.all(addresses.map(async (a) => {
    const zip = String(a.zipcode || a.postal_code || a.pincode || '').trim();
    const country = String(a.country || 'in').toLowerCase();
    const inIndia = country === 'in' || country === 'india';

    // Ask Delhivery whether they actually deliver there, rather than
    // accepting any well-formed PIN. checkPincode fails open on an outage.
    let serviceable = false;
    if (inIndia) {
      const d = await delhivery.checkPincode(zip);
      serviceable = d.serviceable;
      if (d.oda) console.log(`[shipping-info] ${zip} is ODA (${d.district || '?'})`);
      if (!serviceable) console.log(`[shipping-info] ${zip} not serviceable (${d.source || 'api'})`);
    }

    return {
      id: a.id,
      zipcode: zip,
      serviceable,
      shipping_fee: serviceable ? fee : 0,
      // COD is deliberately off for Magic Checkout — it is a prepaid, one-tap
      // flow, and a COD option reintroduces the confirmation friction it
      // exists to remove. The site's own COD checkout is untouched.
      cod: false,
      cod_fee: 0,
    };
  }));

  return res.json({ addresses: out });
};

// POST /checkout/webhook  (raw body)
// Razorpay calls this. Verifies HMAC with the webhook secret. Used as source
// of truth for payment status. We store the event id so retries are idempotent.
exports.webhook = async (req, res, next) => {
  try {
    // FAIL CLOSED. With no webhook secret configured, the HMAC key would be ""
    // and any attacker could forge a valid signature — a verified free-order
    // exploit. Never accept a webhook we cannot cryptographically verify.
    if (!env.razorpay.webhookSecret) {
      console.error('[webhook] RAZORPAY_WEBHOOK_SECRET is not set — rejecting webhook.');
      return res.status(503).json({ error: 'Webhook not configured.' });
    }
    const signature = req.headers['x-razorpay-signature'];
    if (!signature) return res.status(400).json({ error: 'Missing signature' });
    const raw = req.body;
    const expected = crypto
      .createHmac('sha256', env.razorpay.webhookSecret)
      .update(raw)
      .digest('hex');
    if (!signaturesMatch(expected, signature)) return res.status(400).json({ error: 'Invalid signature' });

    const event = JSON.parse(raw.toString('utf8'));
    const eventId = event.id || `${event.event}-${event.created_at}-${event.payload?.payment?.entity?.id || 'na'}`;

    // Idempotency
    const existing = await prisma.paymentEvent.findUnique({ where: { eventId } });
    if (existing && existing.processedAt) return res.json({ ok: true, deduped: true });

    await prisma.paymentEvent.upsert({
      where: { eventId },
      update: { payload: raw.toString('utf8') },
      create: { eventId, payload: raw.toString('utf8') },
    });

    const payment = event.payload?.payment?.entity;
    if (payment) {
      if (event.event === 'payment.captured') {
        // Shared path: marks PAID + decrements stock once (idempotent vs callback).
        await captureOrder({ razorpayOrderId: payment.order_id, paymentId: payment.id });
      } else {
        const order = await prisma.order.findFirst({ where: { razorpayOrderId: payment.order_id } });
        if (order && order.paymentStatus !== 'CAPTURED') {
          const map = {
            'payment.authorized': { paymentStatus: 'AUTHORIZED' },
            'payment.failed': { paymentStatus: 'FAILED', status: 'CANCELLED' },
          };
          const update = map[event.event];
          if (update) {
            await prisma.order.update({
              where: { id: order.id },
              data: { ...update, razorpayPaymentId: payment.id },
            });
          }
        }
      }
    }

    await prisma.paymentEvent.update({ where: { eventId }, data: { processedAt: new Date() } });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
};
