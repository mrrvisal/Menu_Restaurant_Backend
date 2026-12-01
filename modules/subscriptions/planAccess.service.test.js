const test = require("node:test");
const assert = require("node:assert/strict");
const { getPlan, getNextPlan } = require("./subscriptions.plans");
const {
  buildLimitDetails,
  featureError,
  getCalendarMonthRange,
  ORDER_LIMIT_TIME_ZONE,
  PlanLimitError,
  sendPlanLimitError,
} = require("./planAccess.service");

test("plan definitions expose server-side limits and capabilities", () => {
  assert.deepEqual(getPlan("free").limits, {
    restaurants: 1,
    productsPerRestaurant: 10,
    categoriesPerRestaurant: 2,
    ordersPerMonth: 10,
  });
  assert.equal(getPlan("basic").capabilities.analytics, true);
  assert.equal(getPlan("basic").capabilities.kitchen_display, false);
  assert.equal(getPlan("standard").limits.productsPerRestaurant, null);
});

test("quota errors identify the current usage and the next plan that allows it", () => {
  const error = buildLimitDetails(getPlan("free"), "products", 10, 11);
  assert.equal(error.code, "PLAN_LIMIT_EXCEEDED");
  assert.equal(error.limit, 10);
  assert.equal(error.currentUsage, 10);
  assert.equal(error.requestedUsage, 11);
  assert.equal(error.plan, "free");
  assert.equal(error.requiredPlan, "basic");
  assert.equal(buildLimitDetails(getPlan("standard"), "products", 500, 501), null);
});

test("the next plan is chosen based on capacity, not just plan adjacency", () => {
  assert.equal(getNextPlan("free", "restaurants", 4).id, "standard");
});

test("every configured quota is enforced at its boundary", () => {
  const resources = [
    ["restaurants", "restaurants"],
    ["products", "productsPerRestaurant"],
    ["categories", "categoriesPerRestaurant"],
    ["orders", "ordersPerMonth"],
  ];

  for (const plan of [getPlan("free"), getPlan("basic"), getPlan("standard")]) {
    for (const [resource, limitKey] of resources) {
      const limit = plan.limits[limitKey];
      if (limit === null) {
        assert.equal(buildLimitDetails(plan, resource, 1000, 1001), null);
      } else {
        const error = buildLimitDetails(plan, resource, limit, limit + 1);
        assert.equal(error.code, "PLAN_LIMIT_EXCEEDED");
        assert.equal(error.currentUsage, limit);
        assert.equal(error.limit, limit);
        assert.equal(error.requiredPlan, plan.id === "free" ? "basic" : "standard");
      }
    }
  }
});

test("premium-feature errors identify the first eligible plan", () => {
  assert.equal(featureError(getPlan("free"), "analytics").requiredPlan, "basic");
  assert.equal(featureError(getPlan("basic"), "kitchen_display").requiredPlan, "standard");
  assert.equal(featureError(getPlan("free"), "telegram_bot").requiredPlan, "standard");
});

test("plan-limit API errors are clear and localized", () => {
  const response = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
    },
  };
  const details = buildLimitDetails(getPlan("free"), "restaurants", 1, 2);

  assert.equal(sendPlanLimitError(response, new PlanLimitError(details), "km-KH"), true);
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.code, "PLAN_LIMIT_EXCEEDED");
  assert.equal(response.body.error, details.message_km);
  assert.equal(response.body.requiredPlan, "basic");
});

test("monthly quota windows use Phnom Penh calendar boundaries", () => {
  const range = getCalendarMonthRange(new Date("2026-03-31T17:00:00.000Z"));
  assert.equal(ORDER_LIMIT_TIME_ZONE, "Asia/Phnom_Penh");
  assert.equal(range.label, "2026-04");
  assert.equal(range.start.toISOString(), "2026-03-31T17:00:00.000Z");
  assert.equal(range.end.toISOString(), "2026-04-30T17:00:00.000Z");
});
