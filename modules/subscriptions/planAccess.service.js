const db = require("../../config/db");
const { PLANS, getPlan, getNextPlan } = require("./subscriptions.plans");

const ORDER_LIMIT_TIME_ZONE = "Asia/Phnom_Penh";
const PHNOM_PENH_OFFSET_MS = 7 * 60 * 60 * 1000;

const RESOURCE_DEFINITIONS = {
  restaurants: {
    limitKey: "restaurants",
    message: "You have reached your restaurant limit.",
    messageKm: "អ្នកបានឈានដល់ចំនួនភោជនីយដ្ឋានអតិបរមារបស់គម្រោងនេះហើយ។",
  },
  products: {
    limitKey: "productsPerRestaurant",
    message: "You have reached the product limit for this restaurant.",
    messageKm: "អ្នកបានឈានដល់ចំនួនមុខម្ហូបអតិបរមាសម្រាប់ភោជនីយដ្ឋាននេះហើយ។",
  },
  categories: {
    limitKey: "categoriesPerRestaurant",
    message: "You have reached the category limit for this restaurant.",
    messageKm: "អ្នកបានឈានដល់ចំនួនប្រភេទអតិបរមាសម្រាប់ភោជនីយដ្ឋាននេះហើយ។",
  },
  orders: {
    limitKey: "ordersPerMonth",
    message: "You have reached your monthly order limit.",
    messageKm: "អ្នកបានឈានដល់ចំនួនការកម្មង់ប្រចាំខែអតិបរមាហើយ។",
  },
};

class PlanLimitError extends Error {
  constructor(details) {
    super(details.message);
    this.name = "PlanLimitError";
    this.details = details;
  }
}

function getCalendarMonthRange(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: ORDER_LIMIT_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  if (!year || !month) throw new Error("Could not determine the order quota month");

  const start = new Date(
    Date.UTC(year, month - 1, 1) - PHNOM_PENH_OFFSET_MS,
  );
  const end = new Date(Date.UTC(year, month, 1) - PHNOM_PENH_OFFSET_MS);

  return {
    start,
    end,
    label: `${year}-${String(month).padStart(2, "0")}`,
    timeZone: ORDER_LIMIT_TIME_ZONE,
  };
}

async function getEffectivePlan(userId, executor = db) {
  const [rows] = await executor.query(
    `SELECT * FROM subscriptions
     WHERE user_id = ? AND plan_id <> 'free'
       AND status IN ('active', 'scheduled')
       AND (starts_at IS NULL OR starts_at <= NOW())
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY starts_at DESC, id DESC
     LIMIT 1`,
    [userId],
  );
  const subscription = rows[0] || null;
  const plan = getPlan(subscription?.plan_id) || getPlan("free");
  return { plan, subscription };
}

function buildLimitDetails(plan, resource, currentUsage, requestedUsage = currentUsage + 1) {
  const definition = RESOURCE_DEFINITIONS[resource];
  if (!definition) throw new Error(`Unknown plan-limited resource: ${resource}`);
  const limit = plan.limits[definition.limitKey];
  if (limit === null || requestedUsage <= limit) return null;

  const requiredPlan = getNextPlan(plan.id, definition.limitKey, requestedUsage);
  return {
    success: false,
    code: "PLAN_LIMIT_EXCEEDED",
    message: definition.message,
    message_km: definition.messageKm,
    resource,
    limit,
    currentUsage,
    requestedUsage,
    plan: plan.id,
    upgradeRequired: Boolean(requiredPlan),
    requiredPlan: requiredPlan?.id || null,
  };
}

async function lockUser(executor, userId) {
  const [rows] = await executor.query(
    "SELECT id FROM users WHERE id = ? FOR UPDATE",
    [userId],
  );
  if (!rows.length) {
    const error = new Error("User not found");
    error.code = "USER_NOT_FOUND";
    throw error;
  }
}

async function assertResourceCapacity(
  executor,
  { userId, resource, restaurantId = null, additional = 1 },
) {
  await lockUser(executor, userId);
  const { plan } = await getEffectivePlan(userId, executor);
  const definition = RESOURCE_DEFINITIONS[resource];
  if (!definition) throw new Error(`Unknown plan-limited resource: ${resource}`);

  const limit = plan.limits[definition.limitKey];
  if (limit === null) return { plan, currentUsage: 0, requestedUsage: 0 };

  let countQuery;
  let params;
  if (resource === "restaurants") {
    countQuery = "SELECT COUNT(*) AS usage_count FROM restaurants WHERE owner_id = ?";
    params = [userId];
  } else if (resource === "products" || resource === "categories") {
    if (!restaurantId) throw new Error(`A restaurant is required to count ${resource}`);
    const table = resource === "products" ? "foods" : "categories";
    countQuery = `SELECT COUNT(*) AS usage_count FROM ${table} WHERE restaurant_id = ?`;
    params = [restaurantId];
  } else {
    const month = getCalendarMonthRange();
    countQuery = `SELECT COUNT(*) AS usage_count
      FROM orders o
      JOIN restaurants r ON r.id = o.restaurant_id
      WHERE r.owner_id = ? AND o.status <> 'cancelled'
        AND o.created_at >= ? AND o.created_at < ?`;
    params = [userId, month.start, month.end];
  }

  const [[row]] = await executor.query(countQuery, params);
  const currentUsage = Number(row?.usage_count || 0);
  const requestedUsage = currentUsage + additional;
  const details = buildLimitDetails(plan, resource, currentUsage, requestedUsage);
  if (details) throw new PlanLimitError(details);
  return { plan, currentUsage, requestedUsage };
}

async function getUsage(userId, executor = db, now = new Date()) {
  const [{ plan }, month] = await Promise.all([
    getEffectivePlan(userId, executor),
    Promise.resolve(getCalendarMonthRange(now)),
  ]);
  const [restaurantRows] = await executor.query(
    `SELECT r.id, r.name,
       (SELECT COUNT(*) FROM foods f WHERE f.restaurant_id = r.id) AS products,
       (SELECT COUNT(*) FROM categories c WHERE c.restaurant_id = r.id) AS categories
     FROM restaurants r
     WHERE r.owner_id = ?
     ORDER BY r.id ASC`,
    [userId],
  );
  const [[orderRow]] = await executor.query(
    `SELECT COUNT(*) AS usage_count
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE r.owner_id = ? AND o.status <> 'cancelled'
       AND o.created_at >= ? AND o.created_at < ?`,
    [userId, month.start, month.end],
  );
  const withLimit = (used, limit) => ({
    used: Number(used || 0),
    limit,
    unlimited: limit === null,
  });

  return {
    restaurants: withLimit(
      restaurantRows.length,
      plan.limits.restaurants,
    ),
    productsPerRestaurant: restaurantRows.map((row) => ({
      restaurantId: row.id,
      restaurantName: row.name,
      ...withLimit(row.products, plan.limits.productsPerRestaurant),
    })),
    categoriesPerRestaurant: restaurantRows.map((row) => ({
      restaurantId: row.id,
      restaurantName: row.name,
      ...withLimit(row.categories, plan.limits.categoriesPerRestaurant),
    })),
    ordersThisMonth: {
      ...withLimit(orderRow?.usage_count, plan.limits.ordersPerMonth),
      month: month.label,
      timeZone: month.timeZone,
      periodStart: month.start.toISOString(),
      periodEnd: month.end.toISOString(),
      cancelledOrdersIncluded: false,
    },
  };
}

function localizePlanError(details, locale) {
  const message =
    String(locale || "").toLowerCase().startsWith("km")
      ? details.message_km
      : details.message;
  return { ...details, message, error: message };
}

function sendPlanLimitError(res, error, locale) {
  if (!(error instanceof PlanLimitError)) return false;
  res.status(403).json(localizePlanError(error.details, locale));
  return true;
}

function featureError(plan, feature) {
  const requiredPlan = PLANS.find(
    (candidate) =>
      candidate.rank > plan.rank && candidate.capabilities[feature],
  );
  const featureNames = {
    analytics: ["Analytics and reports", "ស្ថិតិ និងរបាយការណ៍"],
    order_tracking: ["Order tracking", "ការតាមដានការកម្មង់"],
    kitchen_display: ["Kitchen display system", "ប្រព័ន្ធបង្ហាញការកម្មង់ក្នុងផ្ទះបាយ"],
    telegram_bot: ["Telegram Bot integration", "ការភ្ជាប់ Telegram Bot"],
  };
  const [name, nameKm] = featureNames[feature] || [feature, feature];
  return {
    success: false,
    code: "PLAN_FEATURE_UNAVAILABLE",
    feature,
    plan: plan.id,
    upgradeRequired: Boolean(requiredPlan),
    requiredPlan: requiredPlan?.id || null,
    message: `${name} is not included in your current plan.`,
    message_km: `${nameKm} មិនមានក្នុងគម្រោងបច្ចុប្បន្នរបស់អ្នកទេ។`,
  };
}

async function requireFeatureForUser(userId, feature, executor = db) {
  const { plan } = await getEffectivePlan(userId, executor);
  if (plan.capabilities[feature]) return { allowed: true, plan };
  return { allowed: false, plan, error: featureError(plan, feature) };
}

function requirePlanFeature(feature) {
  return async (req, res, next) => {
    if (req.user?.role === "super_admin") return next();
    try {
      const access = await requireFeatureForUser(req.user.id, feature);
      if (!access.allowed) {
        return res
          .status(403)
          .json(localizePlanError(access.error, req.get("accept-language")));
      }
      req.subscriptionPlan = access.plan;
      next();
    } catch (error) {
      console.error("Subscription feature check failed:", error.message);
      res.status(500).json({ error: "Could not verify subscription access" });
    }
  };
}

async function ensureFreeSubscription(userId) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    await lockUser(connection, userId);
    const [rows] = await connection.query(
      "SELECT id FROM subscriptions WHERE user_id = ? AND plan_id = 'free' LIMIT 1",
      [userId],
    );
    if (!rows.length) {
      await connection.query(
        `INSERT INTO subscriptions
         (user_id, plan_id, status, payment_status, amount, currency, starts_at)
         VALUES (?, 'free', 'active', 'not_required', 0, 'USD', NOW())`,
        [userId],
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  ORDER_LIMIT_TIME_ZONE,
  PlanLimitError,
  assertResourceCapacity,
  buildLimitDetails,
  ensureFreeSubscription,
  featureError,
  getCalendarMonthRange,
  getEffectivePlan,
  getUsage,
  lockUser,
  localizePlanError,
  requireFeatureForUser,
  requirePlanFeature,
  sendPlanLimitError,
};
