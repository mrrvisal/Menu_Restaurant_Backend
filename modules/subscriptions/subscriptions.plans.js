const PLANS = [
  {
    id: "free",
    name: "Free",
    price: 0,
    currency: "USD",
    periodDays: 0,
    rank: 0,
    limits: {
      restaurants: 1,
      productsPerRestaurant: 10,
      categoriesPerRestaurant: 2,
      ordersPerMonth: 10,
    },
    capabilities: {
      online_ordering: true,
      analytics: false,
      order_tracking: false,
      kitchen_display: false,
      telegram_bot: false,
    },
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
    rank: 1,
    limits: {
      restaurants: 3,
      productsPerRestaurant: 30,
      categoriesPerRestaurant: 5,
      ordersPerMonth: 300,
    },
    capabilities: {
      online_ordering: true,
      analytics: true,
      order_tracking: true,
      kitchen_display: false,
      telegram_bot: false,
    },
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
    rank: 2,
    limits: {
      restaurants: null,
      productsPerRestaurant: null,
      categoriesPerRestaurant: null,
      ordersPerMonth: null,
    },
    capabilities: {
      online_ordering: true,
      analytics: true,
      order_tracking: true,
      kitchen_display: true,
      telegram_bot: true,
    },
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

function getNextPlan(planId, resource, requestedUsage = 0) {
  const currentPlan = getPlan(planId) || getPlan("free");
  return PLANS.filter((plan) => plan.rank > currentPlan.rank).find((plan) => {
    const limit = plan.limits[resource];
    return limit === null || limit >= requestedUsage;
  });
}

module.exports = { PLANS, getPlan, getNextPlan };
