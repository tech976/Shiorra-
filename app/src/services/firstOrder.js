// "First order only" coupons (e.g. FIRST5).
//
// A customer counts as a repeat customer when any real order — paid or
// further along — matches their account, their email (account or guest
// checkout) or their phone (last 10 digits, on the account or a shipping
// address). Pending / cancelled / refunded orders don't count, so an
// abandoned first attempt doesn't burn the offer.
const prisma = require('../config/db');

const REAL_ORDER = ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'];

function last10(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : null;
}

async function hasPriorOrder({ userId, email, phone } = {}) {
  const em = String(email || '').trim().toLowerCase() || null;
  const ph = last10(phone);
  const or = [];
  if (userId) or.push({ userId });
  if (em) {
    or.push({ guestEmail: { equals: em, mode: 'insensitive' } });
    or.push({ user: { email: { equals: em, mode: 'insensitive' } } });
  }
  if (ph) {
    or.push({ shippingAddress: { phone: { endsWith: ph } } });
    or.push({ user: { phone: { endsWith: ph } } });
  }
  if (!or.length) return false;
  const n = await prisma.order.count({ where: { status: { in: REAL_ORDER }, OR: or } });
  return n > 0;
}

const FIRST_ORDER_MESSAGE = (code) => `${code} is only for your first order.`;

module.exports = { hasPriorOrder, FIRST_ORDER_MESSAGE, REAL_ORDER };
