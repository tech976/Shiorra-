// Shared FAQ answers — the ones that are the same wherever they are asked.
//
// Delivery and Service appear on every product page AND on /faq. They were
// duplicated markup before, which is how two pages end up quoting different
// shipping terms. They live here once and are injected into every view by
// middleware/locals.js as `faqShared`.
//
// Product-specific questions are NOT here: they stay in their own page
// template, next to the rest of that product's copy.
module.exports = {
  delivery: [
    { q: "How long does delivery take?",
      a: "2-5 business days for most Indian addresses. Metros usually 2-3 days, remote pincodes can take up to 7. You'll get a tracking link by email and SMS." },
    { q: "Do you accept returns or provide replacements for products?",
      a: "Given the nature of our products, we do not accept returns or replacements once the order is delivered, due to health, safety and hygiene reasons. In cases of wrong product delivery, manufacturing defects, or any other quality-related issue, you can contact us via email (<a href=\"mailto:contact@shiorra.com\">contact@shiorra.com</a>) to discuss possible options and we will provide an appropriate solution." },
    { q: "Do you ship outside India?",
      a: "Not yet. We're focused on India for now, and international shipping is on the roadmap." }
  ],
  service: [
    { q: "Who makes Shi\u014drra products?",
      a: "Shi\u014drra is a trademark of <strong>K.C. Laboratories</strong>, a 30-year clinical formulation house in India. Every formula is developed in-house and manufactured at our FSSAI &amp; GMP-certified facility." },
    { q: "Are your products tested?",
      a: "Yes. Every batch is lab-tested for potency, purity and heavy-metal limits. We don't ship a batch until it clears." },
    { q: "What does \"Shiori\" mean?",
      a: "\"Shiori\" (\u681e) is the Japanese word for a bookmark, a gentle guide that holds your place. We picked the name because that's the kind of brand we wanted to build: quiet, reliable, with you for the long story." },
    { q: "Who do I write to with questions?",
      a: "Email <a href=\"mailto:hello@shiorra.com\" style=\"color:var(--honey-deep);text-decoration:underline\">hello@shiorra.com</a>. A real human (often pharmacology-trained) replies within 24 hours, Mon-Sat." }
  ],
};
