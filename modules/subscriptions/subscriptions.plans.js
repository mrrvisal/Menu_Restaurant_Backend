const PLANS = [
  {
    id: "free",
    name: "Free",
    price: 0,
    currency: "USD",
    periodDays: 0,
    features: [
      "1 restaurant",
      "10 products",
      "2 categories",
      "10 orders/month",
      "Online Ordering",
    ],
  },
  {
    id: "basic",
    name: "Basic",
    price: 0.01,
    currency: "USD",
    periodDays: 30,
    // price: 2.99,
    features: [
      "Up to 3 restaurants",
      "30 products/restaurant",
      "5 categories/restaurant",
      "300 orders/month",
      "Online Ordering",
      "Analytics & Reports",
      "Order tracking",
    ],
  },
  {
    id: "standard",
    name: "Standard",
    price: 0.02,
    currency: "USD",
    periodDays: 30,
    // price: 4.99,
    recommended: true,
    features: [
      "Unlimited restaurants",
      "Unlimited products",
      "Unlimited categories",
      "Unlimited orders/month",
      "Online Ordering",
      "Analytics & Reports",
      "Order tracking",
      "Kitchen display system",
      "Connect with Telegram Bot",
    ],
  },
];

function getPlan(id) {
  return PLANS.find((plan) => plan.id === id);
}

module.exports = { PLANS, getPlan };
