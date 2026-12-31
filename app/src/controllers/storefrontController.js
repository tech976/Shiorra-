const prisma = require('../config/db');
const { notWithdrawn, isWithdrawn } = require('../config/withdrawn');
const invoiceLink = require('../utils/invoiceLink');
const bundles = require('../config/bundles');

// Each product slug → the specific styled EJS template that mirrors the
// static marketing site. Unknown slugs fall back to the generic page.
const PRODUCT_TEMPLATES = {
  'advanced-iron': 'pages/product-iron',
  'advanced-ginger': 'pages/product-ginger',
  'advanced-energyone': 'pages/product-energyone',
  'joint-max': 'pages/product-joint-max',
};

// The home page references the three Shiōrra SKUs by slug — load them all
// in one query so each product card can submit a real /cart/add form.
async function loadShowcaseProducts() {
  const products = await prisma.product.findMany({
    where: { slug: { in: Object.keys(PRODUCT_TEMPLATES) }, active: true, ...notWithdrawn },
    include: { images: { orderBy: { sortOrder: 'asc' }, take: 1 } },
  });
  return Object.fromEntries(products.map((p) => [p.slug, p]));
}

exports.home = async (req, res, next) => {
  try {
    const bySlug = await loadShowcaseProducts();
    res.render('pages/home', {
      title: 'Shiōrra — wellness, gently formulated',
      ironProduct: bySlug['advanced-iron'] || null,
      gingerProduct: bySlug['advanced-ginger'] || null,
      energyProduct: bySlug['advanced-energyone'] || null,
      jointProduct: bySlug['joint-max'] || null,
      layout: false,
    });
  } catch (err) {
    next(err);
  }
};

exports.shop = async (req, res, next) => {
  try {
    const products = await prisma.product.findMany({
      where: { active: true, ...notWithdrawn },
      include: { images: { orderBy: { sortOrder: 'asc' }, take: 1 } },
      orderBy: [{ featured: 'desc' }, { name: 'asc' }],
    });
    res.render('pages/shop', { title: 'Shop · Shiōrra', products });
  } catch (err) {
    next(err);
  }
};

exports.product = async (req, res, next) => {
  try {
    const product = await prisma.product.findUnique({
      where: { slug: req.params.slug },
      include: { images: { orderBy: { sortOrder: 'asc' } } },
    });
    if (!product || !product.active || isWithdrawn(product)) {
      return res.status(404).render('pages/error', {
        title: 'Not found',
        status: 404,
        message: "We couldn't find that product.",
      });
    }
    // Siblings for the "Pair it with" strip. Read live rather than hard-coded
    // in the template so price, stock and id can never drift from the catalogue.
    // Both `not: product.slug` and notWithdrawn's `notIn` target the SAME key,
    // so spreading one after the other silently replaced the other and every
    // product listed itself under its own "Pair it with". They are merged.
    const pairWith = await prisma.product.findMany({
      where: {
        active: true,
        slug: { not: product.slug, ...(notWithdrawn.slug || {}) },
      },
      include: { images: { orderBy: { sortOrder: 'asc' }, take: 1 } },
      orderBy: { priceInPaise: 'asc' },
    });

    const template = PRODUCT_TEMPLATES[product.slug] || 'pages/product';
    // bundlePrice(qty): the plan total the cart will charge (config/bundles.js),
    // so the plan cards can never advertise a price checkout doesn't honour.
    const bundlePrice = (qty) => bundles.lineTotal(product, qty);
    const opts = { title: `${product.name} · Shiōrra`, product, pairWith, bundlePrice };
    // Marketing templates are self-contained <html> docs; skip the layout.
    if (PRODUCT_TEMPLATES[product.slug]) opts.layout = false;
    res.render(template, opts);
  } catch (err) {
    next(err);
  }
};

exports.about = (req, res) =>
  res.render('pages/about', { title: 'About · Shiōrra', layout: false });

exports.faq = (req, res) =>
  res.render('pages/faq', { title: 'FAQ · Shiōrra', layout: false });

exports.reviews = async (req, res, next) => {
  try {
    const bySlug = await loadShowcaseProducts();
    res.render('pages/reviews', {
      title: 'Reviews · Shiōrra',
      ironProduct: bySlug['advanced-iron'] || null,
      layout: false,
    });
  } catch (err) {
    next(err);
  }
};

exports.contact = (req, res) =>
  res.render('pages/contact', { title: 'Contact · Shiōrra' });

// Guest order tracking. A guest has no account, so they look their order up
// by order number + the email used at checkout. The email must match, so an
// order number alone can't be enumerated.
exports.trackForm = (req, res) =>
  res.render('pages/track', { title: 'Track your order · Shiōrra' });

exports.trackLookup = async (req, res, next) => {
  try {
    const orderNumber = String(req.body.orderNumber || '').trim().toUpperCase();
    const email = String(req.body.email || '').trim().toLowerCase();
    const values = { orderNumber, email };

    if (!orderNumber || !email) {
      return res.render('pages/track', { title: 'Track your order · Shiōrra', error: 'Please enter both your order number and email.', values });
    }

    const order = await prisma.order.findFirst({
      where: { orderNumber },
      include: { items: true, shippingAddress: true, user: { select: { email: true } } },
    });

    // Match the email against the guest email OR the account email. Generic
    // "not found" message either way so an attacker can't tell which part failed.
    const orderEmail = (order && (order.guestEmail || (order.user && order.user.email)) || '').toLowerCase();
    if (!order || orderEmail !== email) {
      return res.render('pages/track', {
        title: 'Track your order · Shiōrra',
        error: "We couldn't find an order with that number and email. Please check both and try again.",
        values,
      });
    }

    res.render('pages/track', { title: `Order ${order.orderNumber} · Shiōrra`, order });
  } catch (err) {
    next(err);
  }
};


// GET /invoice/:orderNumber?t=...
//
// The receipt a buyer can actually open. Requires the signed token rather than
// a login, because a Magic Checkout customer has no password at the moment
// they pay. Renders the same invoice admin and account use.
exports.publicInvoice = async (req, res, next) => {
  try {
    const { orderNumber } = req.params;
    if (!invoiceLink.isValid(orderNumber, req.query.t)) {
      return res.status(404).render('pages/error', {
        title: 'Not found', status: 404, message: 'Invoice not found.',
      });
    }
    const order = await prisma.order.findFirst({
      where: { orderNumber },
      include: { user: true, items: true, shippingAddress: true, coupon: true },
    });
    if (!order) {
      return res.status(404).render('pages/error', {
        title: 'Not found', status: 404, message: 'Invoice not found.',
      });
    }
    res.render('admin/order-invoice', {
      title: `Invoice · ${order.orderNumber}`,
      order,
      layout: false,
    });
  } catch (err) { next(err); }
};
