// backend/routes/index.js
const express = require("express");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const router = express.Router();

const {
  auth,
  softAuth,
  requireSuperAdmin,
  requireOwnerOrAdmin,
} = require("../../common/middleware/auth");
const { JWT_SECRET } = require("../../common/config/secrets");
const { validatePassword } = require("../../common/security/passwordPolicy");
const { addClient } = require("../../common/realtime/sse");
const webpushSvc = require("../notifications/webpush.service");
const db = require("../../config/db");
const { logActivity } = require("../../common/audit/audit");
const { sendMail } = require("../../config/mailer");
const { requirePlanFeature } = require("../subscriptions/planAccess.service");
const { getPlan } = require("../subscriptions/subscriptions.plans");
const { grantPaidPlan } = require("../subscriptions/adminPlanGrant.service");
const { activateSubscription } = require("../subscriptions/subscriptionPayment.service");

router.use(require("../auth/auth.routes"));
router.use(require("../categories/categories.routes"));
router.use(require("../foods/foods.routes"));
router.use(require("../menus/menus.routes"));
router.use(require("../orders/orders.routes"));
router.use(require("../calls/calls.routes"));
router.use(require("../designs/designs.routes"));
router.use(require("../telegram/telegram.routes"));
router.use(require("../subscriptions/subscriptions.routes"));
router.use(require("../support/support.routes"));


// ─── PUBLIC ROUTES ─────────────────────────────────────────
// Restaurant discovery
router.get("/restaurants", async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT id, name, logo_url, default_language, theme_color FROM restaurants WHERE status = 'active' ORDER BY id ASC",
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// ─── ORDER SSE STREAM (real-time new order alerts) ─────────
const authenticateOrderStream = (req, res, next) => {
  // EventSource cannot set headers, so browser clients use a short-lived
  // stream token minted by GET /api/auth/stream-token.
  const streamToken = req.query.stream_token;
  if (streamToken) {
    try {
      const decoded = jwt.verify(String(streamToken), JWT_SECRET);
      if (decoded.typ !== "stream") throw new Error("wrong token type");
      req.user = {
        id: decoded.id,
        email: decoded.email || null,
        role: decoded.role,
        sid: decoded.sid || null,
      };
    } catch (_) {
      return res.status(401).json({ error: "Invalid or expired stream token" });
    }
    return requireOwnerOrAdmin(req, res, next);
  }
  return auth(req, res, () => requireOwnerOrAdmin(req, res, next));
};

const orderStreamHandler = (req, res) => {
    // Resolve the restaurant(s) to stream: the requested one when
    // restaurant_id is supplied (must be owned by the caller), otherwise EVERY
    // restaurant the account owns — so multi-restaurant owners never miss
    // orders, and the stream follows the restaurant selected in the dashboard
    // when the client passes one.
    const fetchRestaurants = () => {
      const requested = parseInt(req.query.restaurant_id || 0);
      if (requested) {
        return db.query(
          "SELECT id FROM restaurants WHERE id = ? AND owner_id = ?",
          [requested, req.user.id],
        );
      }
      return db.query(
        "SELECT id FROM restaurants WHERE owner_id = ? ORDER BY id ASC",
        [req.user.id],
      );
    };

    fetchRestaurants()
      .then(([rows]) => {
        if (!rows.length) {
          return res
            .status(404)
            .json({ error: "No restaurant found for this account" });
        }
        const restaurantIds = rows.map((r) => r.id);

        // Headers for SSE
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        // Send initial event so client knows the stream is live (and for which
        // restaurants)
        res.write(
          `event: connected\ndata: ${JSON.stringify({
            message: "stream connected",
            restaurantIds,
          })}\n\n`,
        );

        // Periodic keep-alive comment (prevents proxy timeouts)
        const heartbeat = setInterval(() => {
          res.write(`: heartbeat\n\n`);
        }, 25000);

        // Register this client for every streamed restaurant
        restaurantIds.forEach((id) => addClient(id, res));

        // Cleanup interval on close (addClient removes the res from each set)
        res.on("close", () => {
          clearInterval(heartbeat);
        });
      })
      .catch((err) => {
        console.error("SSE setup error:", err);
        res.status(500).json({ error: "Server error" });
      });
};

router.get("/orders/stream", authenticateOrderStream, orderStreamHandler);
router.get(
  "/kds/stream",
  authenticateOrderStream,
  requirePlanFeature("kitchen_display"),
  orderStreamHandler,
);

// ─── ADMIN MANAGEMENT ROUTES (Super Admin only) ──────────

// GET /api/admin/admins - List all admins with pagination
router.get("/admin/admins", auth, requireSuperAdmin, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const offset = (page - 1) * limit;
    const search = (req.query.search || "").trim();
    const roleFilter = req.query.role || "";
    const statusFilter = req.query.status || "";

    let whereClause = "";
    const params = [];

    if (search) {
      whereClause = `(u.email LIKE ? OR u.full_name LIKE ?)`;
      const likeSearch = `%${search}%`;
      params.push(likeSearch, likeSearch);
    }

    if (roleFilter && ["owner", "super_admin"].includes(roleFilter)) {
      whereClause = whereClause
        ? `${whereClause} AND u.role = ?`
        : "u.role = ?";
      params.push(roleFilter);
    }

    if (
      statusFilter &&
      ["active", "suspended", "inactive"].includes(statusFilter)
    ) {
      whereClause = whereClause
        ? `${whereClause} AND u.status = ?`
        : "u.status = ?";
      params.push(statusFilter);
    }

    const whereSql = whereClause ? `WHERE ${whereClause}` : "";

    const [countRows] = await db.query(
      `SELECT COUNT(*) as total FROM users u ${whereSql}`,
      params,
    );
    const total = countRows[0].total;

    const [rows] = await db.query(
      `SELECT u.id, u.email, u.full_name, u.role, u.status,
              u.email_verified_at, u.last_login_at, u.created_at,
              (SELECT COUNT(*) FROM restaurants WHERE owner_id = u.id) as restaurant_count,
              (SELECT r.name FROM restaurants r WHERE r.owner_id = u.id LIMIT 1) as restaurant_name
       FROM users u
       ${whereSql}
       ORDER BY u.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );

    res.json({
      success: true,
      admins: rows.map((r) => ({
        id: r.id,
        email: r.email,
        fullName: r.full_name,
        role: r.role,
        status: r.status,
        emailVerified: !!r.email_verified_at,
        lastLoginAt: r.last_login_at,
        createdAt: r.created_at,
        restaurantCount: r.restaurant_count || 0,
        restaurantName: r.restaurant_name,
      })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Get admins error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /api/admin/admins/stats - Get admin statistics
router.get("/admin/admins/stats", auth, requireSuperAdmin, async (req, res) => {
  try {
    const [roleCounts] = await db.query(
      `SELECT role, COUNT(*) as count, SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as active_count
       FROM users
       WHERE role IN ('owner', 'super_admin')
       GROUP BY role`,
    );

    const [restaurantCount] = await db.query(
      "SELECT COUNT(*) as total FROM restaurants",
    );

    const [orderStats] = await db.query(
      `SELECT COUNT(*) as total_orders,
              SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed_orders,
              COALESCE(SUM(CASE WHEN status = 'completed' THEN total ELSE 0 END), 0) as total_revenue
       FROM orders`,
    );

    const [recentAdmins] = await db.query(
      `SELECT id, email, full_name, role, status, created_at
       FROM users
       WHERE role IN ('owner', 'super_admin')
         AND created_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
       ORDER BY created_at DESC
       LIMIT 10`,
    );

    const [activeSessions] = await db.query(
      "SELECT COUNT(*) as count FROM device_sessions WHERE revoked = 0 AND last_active_at >= DATE_SUB(NOW(), INTERVAL 1 HOUR)",
    );

    const stats = {
      byRole: {
        owner: { total: 0, active: 0 },
        super_admin: { total: 0, active: 0 },
      },
      totalRestaurants: restaurantCount[0].total || 0,
      totalOrders: orderStats[0].total_orders || 0,
      completedOrders: orderStats[0].completed_orders || 0,
      totalRevenue: orderStats[0].total_revenue || 0,
      activeSessions: activeSessions[0].count || 0,
      recentAdmins: recentAdmins.map((a) => ({
        id: a.id,
        email: a.email,
        fullName: a.full_name,
        role: a.role,
        status: a.status,
        createdAt: a.created_at,
      })),
    };

    roleCounts.forEach((r) => {
      stats.byRole[r.role] = { total: r.count, active: r.active_count || 0 };
    });

    res.json({ success: true, stats });
  } catch (err) {
    console.error("Get admin stats error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// POST /api/admin/admins - Create a new admin
router.post("/admin/admins", auth, requireSuperAdmin, async (req, res) => {
  try {
    const { email, password, fullName, role } = req.body;

    if (!email || !email.includes("@")) {
      return res.status(400).json({ error: "Valid email is required" });
    }

    if (!role || !["owner", "super_admin"].includes(role)) {
      return res
        .status(400)
        .json({ error: "Role must be 'owner' or 'super_admin'" });
    }

    // #22 — the strong password policy applies to EVERY created account,
    // not just super admins. (Owner accounts without a password may still be
    // created — the owner sets one through the verify/forgot-password flow.)
    if (password) {
      const pwCheck = validatePassword(password);
      if (!pwCheck.valid) {
        return res.status(400).json({
          error: "Password must contain: " + pwCheck.errors.join(", "),
        });
      }
    } else if (role === "super_admin") {
      return res.status(400).json({
        error: "Password must be at least 8 characters for super admin",
      });
    }

    const [existing] = await db.query("SELECT id FROM users WHERE email = ?", [
      email.trim().toLowerCase(),
    ]);
    if (existing.length) {
      return res
        .status(409)
        .json({ error: "Email already exists", code: "EMAIL_EXISTS" });
    }

    const hashedPassword = password ? await bcrypt.hash(password, 10) : "";
    const verifyToken = crypto.randomBytes(32).toString("hex");

    const [result] = await db.query(
      `INSERT INTO users (email, password, full_name, role, status, email_verify_token, email_verified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        email.trim().toLowerCase(),
        hashedPassword,
        fullName?.trim() || "",
        role,
        role === "super_admin" ? "active" : "inactive",
        verifyToken,
        role === "super_admin" ? new Date() : null,
      ],
    );

    const adminId = result.insertId;

    if (role === "owner") {
      await db.query(
        `INSERT INTO restaurants (owner_id, name, status, theme_color, call_button_enabled)
         VALUES (?, ?, 'active', '#0f766e', 0)`,
        [adminId, `${fullName || email.split("@")[0]}'s Restaurant`],
      );
    }

    logActivity({
      userId: req.user.id,
      action: "create_admin",
      description: `Created ${role} admin: ${email}`,
      ipAddress: req.ip,
    });

    res.status(201).json({
      success: true,
      admin: {
        id: adminId,
        email: email.trim().toLowerCase(),
        fullName: fullName?.trim() || "",
        role,
        status: role === "super_admin" ? "active" : "inactive",
        emailVerified: role === "super_admin",
      },
    });
  } catch (err) {
    console.error("Create admin error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// PATCH /api/admin/admins/:id - Update admin
router.patch("/admin/admins/:id", auth, requireSuperAdmin, async (req, res) => {
  try {
    const adminId = parseInt(req.params.id);
    if (isNaN(adminId)) {
      return res.status(400).json({ error: "Invalid admin ID" });
    }

    if (adminId === req.user.id) {
      return res
        .status(403)
        .json({ error: "Cannot modify your own account this way" });
    }

    const { fullName, status } = req.body;
    const updates = [];
    const params = [];

    if (fullName !== undefined) {
      updates.push("full_name = ?");
      params.push(fullName.trim());
    }

    if (status !== undefined) {
      if (!["active", "suspended", "inactive"].includes(status)) {
        return res.status(400).json({ error: "Invalid status" });
      }
      updates.push("status = ?");
      params.push(status);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: "No fields to update" });
    }

    updates.push("updated_at = NOW()");
    params.push(adminId);

    await db.query(
      `UPDATE users SET ${updates.join(", ")} WHERE id = ?`,
      params,
    );

    logActivity({
      userId: req.user.id,
      action: "update_admin",
      description: `Updated admin ${adminId}`,
      ipAddress: req.ip,
    });

    const [rows] = await db.query(
      "SELECT id, email, full_name, role, status, email_verified_at, updated_at FROM users WHERE id = ?",
      [adminId],
    );

    res.json({
      success: true,
      admin: {
        id: rows[0].id,
        email: rows[0].email,
        fullName: rows[0].full_name,
        role: rows[0].role,
        status: rows[0].status,
        emailVerified: !!rows[0].email_verified_at,
        updatedAt: rows[0].updated_at,
      },
    });
  } catch (err) {
    console.error("Update admin error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /api/admin/admins/:id - Delete admin
router.delete(
  "/admin/admins/:id",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    try {
      const adminId = parseInt(req.params.id);
      if (isNaN(adminId)) {
        return res.status(400).json({ error: "Invalid admin ID" });
      }

      if (adminId === req.user.id) {
        return res
          .status(403)
          .json({ error: "Cannot delete your own account" });
      }

      const [rows] = await db.query(
        "SELECT id, email, role FROM users WHERE id = ?",
        [adminId],
      );
      if (!rows.length) {
        return res.status(404).json({ error: "Admin not found" });
      }

      const adminEmail = rows[0].email;
      const adminRole = rows[0].role;

      await db.query("DELETE FROM users WHERE id = ?", [adminId]);

      logActivity({
        userId: req.user.id,
        action: "delete_admin",
        description: `Deleted ${adminRole} admin: ${adminEmail}`,
        ipAddress: req.ip,
      });

      res.json({ success: true, message: "Admin deleted successfully" });
    } catch (err) {
      console.error("Delete admin error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

// ─── SUPER ADMIN ROUTES ────────────────────────────────────
router.get("/admin/users", auth, requireSuperAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT u.id, u.email, u.full_name, u.role, u.status,
              u.email_verified_at, u.last_login_at, u.created_at,
              GROUP_CONCAT(DISTINCT r.name ORDER BY r.name SEPARATOR ', ') AS restaurant_name,
              (SELECT s.plan_id FROM subscriptions s
               WHERE s.user_id = u.id AND s.plan_id <> 'free'
                 AND s.status IN ('active', 'scheduled')
                 AND (s.starts_at IS NULL OR s.starts_at <= NOW())
                 AND (s.expires_at IS NULL OR s.expires_at > NOW())
               ORDER BY s.starts_at DESC, s.id DESC LIMIT 1) AS subscription_plan_id,
              (SELECT s.expires_at FROM subscriptions s
               WHERE s.user_id = u.id AND s.plan_id <> 'free'
                 AND s.status IN ('active', 'scheduled')
                 AND (s.starts_at IS NULL OR s.starts_at <= NOW())
                 AND (s.expires_at IS NULL OR s.expires_at > NOW())
               ORDER BY s.starts_at DESC, s.id DESC LIMIT 1) AS subscription_expires_at
       FROM users u
       LEFT JOIN restaurants r ON r.owner_id = u.id
       GROUP BY u.id
       ORDER BY u.created_at DESC`,
    );
    res.json(rows);
  } catch (err) {
    console.error("Admin users fetch error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.post(
  "/admin/users/:id/plan",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return res.status(400).json({ error: "Invalid user ID" });
    }

    const plan = getPlan(req.body?.planId);
    if (!plan || plan.id === "free" || !plan.periodDays) {
      return res.status(400).json({ error: "Choose a valid paid plan" });
    }

    try {
      const subscription = await grantPaidPlan(userId, plan);
      logActivity({
        userId: req.user.id,
        action: "subscription_admin_grant",
        description: `Granted ${plan.id} plan to user #${userId} for ${plan.periodDays} days`,
        ipAddress: req.ip,
      });
      return res.status(201).json({
        success: true,
        subscription: {
          id: subscription.id,
          planId: subscription.plan_id,
          status: subscription.status,
          paymentStatus: subscription.payment_status,
          startsAt: subscription.starts_at,
          expiresAt: subscription.expires_at,
        },
      });
    } catch (err) {
      if (err.code === "USER_NOT_FOUND") {
        return res.status(404).json({ error: err.message });
      }
      if (err.code === "NOT_AN_OWNER") {
        return res.status(400).json({ error: err.message });
      }
      if (err.code === "UNRESOLVED_PAYMENT") {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      console.error("Admin plan grant error:", err);
      return res.status(500).json({ error: "Could not grant the paid plan" });
    }
  },
);

router.get(
  "/admin/users/:id/payments",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    const userId = Number(req.params.id);
    if (!Number.isSafeInteger(userId) || userId < 1) {
      return res.status(400).json({ error: "Invalid user ID" });
    }

    try {
      const [users] = await db.query(
        "SELECT role FROM users WHERE id = ? LIMIT 1",
        [userId],
      );
      if (!users.length) return res.status(404).json({ error: "User not found" });
      if (users[0].role !== "owner") {
        return res.status(400).json({ error: "Payment history is only available for owner accounts" });
      }

      const [rows] = await db.query(
        `SELECT id, plan_id, status, payment_status, amount, currency,
                created_at, starts_at, expires_at
         FROM subscriptions
         WHERE user_id = ? AND plan_id <> 'free'
         ORDER BY id DESC LIMIT 10`,
        [userId],
      );
      return res.json(rows.map((row) => ({
        id: row.id,
        planId: row.plan_id,
        status: row.status,
        paymentStatus: row.payment_status,
        amount: row.amount,
        currency: row.currency,
        createdAt: row.created_at,
        startsAt: row.starts_at,
        expiresAt: row.expires_at,
      })));
    } catch (err) {
      console.error("Admin payment history fetch error:", err);
      return res.status(500).json({ error: "Could not load payment history" });
    }
  },
);

router.post(
  "/admin/users/:id/payments/:paymentId/approve",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    const userId = Number(req.params.id);
    const paymentId = Number(req.params.paymentId);
    if (
      !Number.isSafeInteger(userId) ||
      userId < 1 ||
      !Number.isSafeInteger(paymentId) ||
      paymentId < 1
    ) {
      return res.status(400).json({ error: "Invalid payment or user ID" });
    }

    try {
      const [rows] = await db.query(
        `SELECT s.id, s.user_id, s.plan_id, s.status, s.payment_status,
                s.amount, s.currency, s.expires_at, u.role
         FROM subscriptions s
         JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.user_id = ? AND s.plan_id <> 'free'
         LIMIT 1`,
        [paymentId, userId],
      );
      const payment = rows[0];
      if (!payment) return res.status(404).json({ error: "Payment not found" });
      if (payment.role !== "owner") {
        return res.status(400).json({ error: "Only owner payments can be approved" });
      }

      const approvableStatuses = ["pending", "failed", "review"];
      const approvableSubscriptionStates = ["pending", "expired", "cancelled", "review"];
      if (
        !approvableStatuses.includes(payment.payment_status) ||
        !approvableSubscriptionStates.includes(payment.status) ||
        payment.expires_at
      ) {
        return res.status(409).json({
          code: "PAYMENT_NOT_APPROVABLE",
          error: "This payment is no longer awaiting approval",
        });
      }
      const plan = getPlan(payment.plan_id);
      if (!plan?.periodDays) {
        return res.status(409).json({
          code: "INVALID_PLAN",
          error: "This payment does not have a valid paid plan",
        });
      }

      const subscription = await activateSubscription(paymentId, null);
      if (
        !subscription ||
        subscription.payment_status !== "paid" ||
        !["active", "scheduled"].includes(subscription.status)
      ) {
        return res.status(409).json({
          code: "PAYMENT_NOT_APPROVABLE",
          error: "The payment could not be approved",
        });
      }

      logActivity({
        userId: req.user.id,
        action: "subscription_payment_manual_approval",
        description: `Manually confirmed payment #${paymentId} for user #${userId}: ${payment.amount} ${payment.currency} (${payment.plan_id})`,
        ipAddress: req.ip,
      });
      return res.json({
        success: true,
        subscription: {
          id: subscription.id,
          planId: subscription.plan_id,
          status: subscription.status,
          paymentStatus: subscription.payment_status,
          startsAt: subscription.starts_at,
          expiresAt: subscription.expires_at,
        },
      });
    } catch (err) {
      console.error("Admin payment approval error:", err);
      return res.status(500).json({ error: "Could not approve the payment" });
    }
  },
);

router.patch(
  "/admin/users/:id/status",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    const { status } = req.body;
    if (!["active", "suspended", "inactive"].includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    try {
      await db.query("UPDATE users SET status = ? WHERE id = ?", [
        status,
        req.params.id,
      ]);
      logActivity({
        userId: req.user.id,
        action: "user_status",
        description: `Changed user #${req.params.id} status → ${status}`,
        ipAddress: req.ip,
      });
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Super Admin: change a user's role (owner <-> super_admin)
router.patch(
  "/admin/users/:id/role",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    const { role } = req.body;
    if (!["owner", "super_admin"].includes(role)) {
      return res.status(400).json({ error: "Invalid role" });
    }
    // Safety: a super admin cannot change their own role (avoid lockout)
    if (parseInt(req.params.id) === req.user.id) {
      return res.status(400).json({ error: "You cannot change your own role" });
    }
    try {
      const [result] = await db.query(
        "UPDATE users SET role = ? WHERE id = ?",
        [role, req.params.id],
      );
      if (!result.affectedRows) {
        return res.status(404).json({ error: "User not found" });
      }
      logActivity({
        userId: req.user.id,
        action: "user_role",
        description: `Changed user #${req.params.id} role → ${role}`,
        ipAddress: req.ip,
      });
      res.json({ success: true });
    } catch (err) {
      console.error("Admin change role error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Super Admin: Manually verify a user's email
router.post(
  "/admin/users/:id/verify",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    try {
      const [rows] = await db.query(
        "SELECT id, email, email_verified_at FROM users WHERE id = ?",
        [req.params.id],
      );
      if (!rows.length) {
        return res.status(404).json({ error: "User not found" });
      }
      if (rows[0].email_verified_at) {
        return res.json({ success: true, message: "Email already verified" });
      }
      await db.query(
        "UPDATE users SET email_verified_at = NOW(), email_verify_token = NULL, status = 'active' WHERE id = ?",
        [req.params.id],
      );
      logActivity({
        userId: req.user.id,
        action: "user_verified",
        description: `Verified email for user ${rows[0].email}`,
        ipAddress: req.ip,
      });
      res.json({ success: true, message: "User email verified successfully" });
    } catch (err) {
      console.error("Admin verify user error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Super Admin: Resend verification email to a user
router.post(
  "/admin/users/:id/resend-verification",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    try {
      const [rows] = await db.query(
        "SELECT id, email, email_verified_at FROM users WHERE id = ?",
        [req.params.id],
      );
      if (!rows.length) {
        return res.status(404).json({ error: "User not found" });
      }
      const user = rows[0];
      if (user.email_verified_at) {
        return res.json({ success: true, message: "Email already verified" });
      }

      // Generate new verification token
      const verifyToken = crypto.randomBytes(32).toString("hex");
      await db.query("UPDATE users SET email_verify_token = ? WHERE id = ?", [
        verifyToken,
        user.id,
      ]);

      // Send verification email
      const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";
      const verifyUrl = `${FRONTEND_URL}/verify-email?token=${verifyToken}`;
      sendMail({
        to: user.email,
        subject: "Verify your email - Digital Menu",
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
            <div style="text-align: center; margin-bottom: 24px;">
              <div style="width: 48px; height: 48px; background: #166534; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center;">
                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
              </div>
            </div>
            <h2 style="color: #14532d; text-align: center; margin-bottom: 16px;">Email Verification</h2>
            <p style="color: #4a6650; line-height: 1.6; margin-bottom: 20px;">
              Hello${user.full_name ? " " + user.full_name : ""},<br/><br/>
              An administrator has requested you to verify your email address. Please click the button below to verify.
            </p>
            <div style="text-align: center; margin-bottom: 24px;">
              <a href="${verifyUrl}" style="display: inline-block; padding: 14px 32px; background: linear-gradient(135deg, #166534, #22c55e); color: white; text-decoration: none; border-radius: 10px; font-weight: 700; font-size: 14px;">
                Verify Email Address
              </a>
            </div>
            <p style="color: #6b7280; font-size: 12px; text-align: center;">
              Or copy this link into your browser:<br/>
              <a href="${verifyUrl}" style="color: #22c55e; word-break: break-all;">${verifyUrl}</a>
            </p>
            <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 24px 0;" />
            <p style="color: #9ca3af; font-size: 11px; text-align: center;">
              This link expires when a new verification is requested. If you didn't expect this email, please ignore it.
            </p>
          </div>
        `,
      }).catch((err) =>
        console.error("Background email send failed:", err.message),
      );

      res.json({ success: true, message: "Verification email sent" });
    } catch (err) {
      console.error("Admin resend verification error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Super Admin: recent login history fora user (from device_login_history audit trail))
router.get(
  "/admin/users/:id/login-history",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    try {
      const [rows] = await db.query(
        `SELECT dlh.id, dlh.device_id AS deviceId,
                dlh.device_name AS deviceName, dlh.method,
                COALESCE(dlh.ip_address, ds.ip_address) AS ipAddress,
                COALESCE(dlh.city, ds.city) AS city,
                COALESCE(dlh.region, ds.region) AS region,
                COALESCE(dlh.country, ds.country) AS country,
                COALESCE(dlh.browser, ds.browser) AS browser,
                COALESCE(dlh.os, ds.os) AS os,
                COALESCE(dlh.asn, ds.asn) AS asn,
                COALESCE(dlh.user_agent, ds.user_agent) AS userAgent,
                dlh.created_at AS createdAt,
                ds.device_type AS deviceType, ds.browser_version AS browserVersion,
                ds.os_version AS osVersion, ds.screen, ds.timezone, ds.language,
                ds.platform, ds.hardware, ds.isp, ds.latitude, ds.longitude,
                ds.org, ds.is_proxy AS isProxy, ds.is_hosting AS isHosting,
                ds.login_count AS loginCount, ds.last_active_at AS lastActiveAt,
                ds.revoked, ds.revoked_at AS revokedAt
         FROM device_login_history dlh
         LEFT JOIN device_sessions ds
           ON ds.user_id = dlh.user_id AND ds.device_id = dlh.device_id
         WHERE dlh.user_id = ?
         ORDER BY dlh.id DESC
         LIMIT 15`,
        [req.params.id],
      );
      res.json(rows);
    } catch (err) {
      if (err.code === "ER_NO_SUCH_TABLE") return res.json([]);
      console.error("Admin login history error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Super Admin: reset a user's password to a temporary one (returned once)
router.post(
  "/admin/users/:id/reset-password",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    try {
      const [rows] = await db.query("SELECT id FROM users WHERE id = ?", [
        req.params.id,
      ]);
      if (!rows.length)
        return res.status(404).json({ error: "User not found" });

      // Readable temp password (avoid 0/O, 1/l/I ambiguities) — 16 chars from
      // a CSPRNG (#18: Math.random is not suitable for credentials)
      const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
      let tempPassword = "";
      for (let i = 0; i < 16; i++)
        tempPassword += chars.charAt(crypto.randomInt(0, chars.length));
      const hash = await bcrypt.hash(tempPassword, 10);
      await db.query("UPDATE users SET password = ? WHERE id = ?", [
        hash,
        req.params.id,
      ]);
      logActivity({
        userId: req.user.id,
        action: "password_reset_admin",
        description: `Admin reset password for user #${req.params.id}`,
        ipAddress: req.ip,
      });
      res.json({ success: true, tempPassword });
    } catch (err) {
      console.error("Admin reset password error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

// Super Admin: deletea user account (cascades their restaurants, menus, foods, orders))
router.delete("/admin/users/:id", auth, requireSuperAdmin, async (req, res) => {
  // Never allow deleting your own account (would lock the system out)
  if (parseInt(req.params.id) === req.user.id) {
    return res
      .status(400)
      .json({ error: "You cannot delete your own account" });
  }
  try {
    const [result] = await db.query("DELETE FROM users WHERE id = ?", [
      req.params.id,
    ]);
    if (!result.affectedRows)
      return res.status(404).json({ error: "User not found" });
    logActivity({
      userId: req.user.id,
      action: "user_deleted",
      description: `Deleted user #${req.params.id}`,
      ipAddress: req.ip,
    });
    res.json({ success: true });
  } catch (err) {
    console.error("Admin delete user error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/admin/restaurants", auth, requireSuperAdmin, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT r.*, u.email AS owner_email,
              (SELECT COUNT(*) FROM orders o WHERE o.restaurant_id = r.id) AS orders_count,
              (SELECT COUNT(*) FROM foods f WHERE f.restaurant_id = r.id) AS foods_count
       FROM restaurants r
       JOIN users u ON u.id = r.owner_id
       ORDER BY r.created_at DESC`,
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// Super Admin: suspend / activate / deactivate a restaurant
router.patch(
  "/admin/restaurants/:id/status",
  auth,
  requireSuperAdmin,
  async (req, res) => {
    const { status } = req.body;
    if (!["active", "inactive", "suspended"].includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    try {
      const [result] = await db.query(
        "UPDATE restaurants SET status = ? WHERE id = ?",
        [status, req.params.id],
      );
      if (!result.affectedRows) {
        return res.status(404).json({ error: "Restaurant not found" });
      }
      logActivity({
        userId: req.user.id,
        action: "restaurant_status",
        description: `Changed restaurant #${req.params.id} status → ${status}`,
        ipAddress: req.ip,
      });
      res.json({ success: true });
    } catch (err) {
      console.error("Admin restaurant status error:", err);
      res.status(500).json({ error: "Server error" });
    }
  },
);

router.get("/admin/stats", auth, requireSuperAdmin, async (req, res) => {
  try {
    const [[{ totalUsers }]] = await db.query(
      "SELECT COUNT(*) AS totalUsers FROM users",
    );
    const [[{ totalRestaurants }]] = await db.query(
      "SELECT COUNT(*) AS totalRestaurants FROM restaurants",
    );
    const [[{ totalOrders }]] = await db.query(
      "SELECT COUNT(*) AS totalOrders FROM orders",
    );
    const [[{ totalFoods }]] = await db.query(
      "SELECT COUNT(*) AS totalFoods FROM foods",
    );
    const [[{ todayOrders }]] = await db.query(
      "SELECT COUNT(*) AS todayOrders FROM orders WHERE created_at >= CURDATE()",
    );
    const [[{ revenue }]] = await db.query(
      "SELECT COALESCE(SUM(total), 0) AS revenue FROM orders",
    );
    const [[{ orderSales }]] = await db.query(
      "SELECT COALESCE(SUM(total), 0) AS orderSales FROM orders WHERE status <> 'cancelled'",
    );
    const [[{ unverifiedUsers }]] = await db.query(
      "SELECT COUNT(*) AS unverifiedUsers FROM users WHERE email_verified_at IS NULL",
    );
    const [[{ pendingOrders }]] = await db.query(
      "SELECT COUNT(*) AS pendingOrders FROM orders WHERE status = 'pending'",
    );
    res.json({
      totalUsers,
      totalRestaurants,
      totalOrders,
      totalFoods,
      todayOrders,
      revenue,
      orderSales,
      unverifiedUsers,
      pendingOrders,
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/admin/health", auth, requireSuperAdmin, async (_req, res) => {
  const startedAt = Date.now();
  let database = { status: "healthy", latencyMs: null };
  try {
    await db.query("SELECT 1");
    database.latencyMs = Date.now() - startedAt;
  } catch (err) {
    console.error("Admin health database check failed:", err);
    database = { status: "unavailable", latencyMs: Date.now() - startedAt };
  }

  const healthy = database.status === "healthy";
  res.status(healthy ? 200 : 503).json({
    status: healthy ? "healthy" : "degraded",
    uptimeSeconds: Math.floor(process.uptime()),
    checkedAt: new Date().toISOString(),
    checks: {
      api: { status: "healthy" },
      database,
      email: { status: process.env.BREVO_API_KEY ? "configured" : "not_configured" },
      telegram: { status: process.env.TELEGRAM_BOT_TOKEN ? "configured" : "not_configured" },
    },
  });
});

router.get("/admin/billing", auth, requireSuperAdmin, async (req, res) => {
  const pendingPaymentCondition = `
    s.plan_id <> 'free'
    AND s.expires_at IS NULL
    AND s.payment_status IN ('pending', 'failed', 'review')
    AND s.status IN ('pending', 'expired', 'cancelled', 'review')
    AND u.role = 'owner'`;
  try {
    const [
      [paidThisMonth],
      [[{ pendingPaymentCount }]],
      [[{ expiringSubscriptionCount }]],
      [pendingPayments],
      [expiringSubscriptions],
    ] = await Promise.all([
      db.query(
        `SELECT s.currency, COALESCE(SUM(s.amount), 0) AS total
         FROM subscriptions s
         WHERE s.payment_status = 'paid' AND s.amount > 0
           AND s.created_at >= DATE_FORMAT(NOW(), '%Y-%m-01')
         GROUP BY s.currency
         ORDER BY s.currency`,
      ),
      db.query(
        `SELECT COUNT(*) AS pendingPaymentCount
         FROM subscriptions s
         JOIN users u ON u.id = s.user_id
         WHERE ${pendingPaymentCondition}`,
      ),
      db.query(
        `SELECT COUNT(*) AS expiringSubscriptionCount
         FROM subscriptions s
         JOIN users u ON u.id = s.user_id
         WHERE s.plan_id <> 'free'
           AND s.status IN ('active', 'scheduled')
           AND s.expires_at > NOW()
           AND s.expires_at <= DATE_ADD(NOW(), INTERVAL 30 DAY)
           AND u.role = 'owner'`,
      ),
      db.query(
        `SELECT s.id, s.user_id AS userId, u.full_name AS fullName,
                u.email, u.status AS userStatus, s.plan_id AS planId,
                s.status, s.payment_status AS paymentStatus, s.amount,
                s.currency, s.created_at AS createdAt
         FROM subscriptions s
         JOIN users u ON u.id = s.user_id
         WHERE ${pendingPaymentCondition}
         ORDER BY CASE s.payment_status
                    WHEN 'review' THEN 0
                    WHEN 'failed' THEN 1
                    ELSE 2
                  END,
                  s.created_at ASC
         LIMIT 100`,
      ),
      db.query(
        `SELECT s.id, s.user_id AS userId, u.full_name AS fullName,
                u.email, u.status AS userStatus, s.plan_id AS planId,
                s.status, s.expires_at AS expiresAt
         FROM subscriptions s
         JOIN users u ON u.id = s.user_id
         WHERE s.plan_id <> 'free'
           AND s.status IN ('active', 'scheduled')
           AND s.expires_at > NOW()
           AND s.expires_at <= DATE_ADD(NOW(), INTERVAL 30 DAY)
           AND u.role = 'owner'
         ORDER BY s.expires_at ASC
         LIMIT 100`,
      ),
    ]);

    res.json({
      paidThisMonth,
      pendingPaymentCount,
      expiringSubscriptionCount,
      pendingPayments,
      expiringSubscriptions,
    });
  } catch (err) {
    console.error("Admin billing overview error:", err);
    res.status(500).json({ error: "Could not load billing overview" });
  }
});

// Super Admin: global order feed (all restaurants, optional status filter)
router.get("/admin/orders", auth, requireSuperAdmin, async (req, res) => {
  try {
    const status = req.query.status;
    const limit = Math.min(parseInt(req.query.limit || 100, 10), 500);
    const filters = [limit];
    let whereClause = "";
    if (
      status &&
      [
        "pending",
        "confirmed",
        "preparing",
        "ready",
        "served",
        "cancelled",
      ].includes(status)
    ) {
      whereClause = "WHERE o.status = ? ";
      filters.unshift(status);
    }
    const [rows] = await db.query(
      `SELECT o.id, o.restaurant_id, o.table_no AS tableNo, o.customer_name AS customerName,
              o.items, o.note, o.total, o.status, o.created_at AS createdAt,
              r.name AS restaurant_name
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       ${whereClause}
       ORDER BY o.created_at DESC
       LIMIT ?`,
      filters,
    );
    res.json(rows);
  } catch (err) {
    console.error("Admin orders error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Super Admin: consolidated ACCESS + ACTIVITY feed across ALL users
// Session heartbeat (last_active_at) comes from middleware/auth throttled updates.
router.get("/admin/access", auth, requireSuperAdmin, async (req, res) => {
  try {
    // ── Summary stats ──────────────────────────────────────────
    const [[stats]] = await db.query(
      `SELECT
         (SELECT COUNT(*) FROM device_login_history)                  AS totalLogins,
         (SELECT COUNT(*) FROM device_login_history WHERE created_at >= CURDATE()) AS loginsToday,
         (SELECT COUNT(DISTINCT user_id) FROM device_login_history WHERE created_at >= CURDATE()) AS usersToday,
         (SELECT COUNT(*) FROM device_sessions WHERE revoked = 0)     AS activeSessions,
         (SELECT COUNT(*) FROM device_sessions WHERE revoked = 1)     AS revokedSessions,
         (SELECT COUNT(*) FROM device_sessions
          WHERE revoked = 0 AND last_active_at >= (NOW() - INTERVAL 15 MINUTE)) AS onlineNow
       FROM dual`,
    );

    // ── Current live sessions (every device logged in, anything sent recent heartbeat) ──
    const [sessions] = await db.query(
      `SELECT ds.id, ds.device_id AS deviceId, ds.device_name AS deviceName,
              ds.device_type AS deviceType, ds.browser, ds.browser_version AS browserVersion,
              ds.os, ds.screen, ds.timezone, ds.language, ds.platform, ds.hardware,
              ds.ip_address AS ipAddress, ds.city, ds.region, ds.country,
              ds.login_count AS loginCount, ds.last_active_at AS lastActiveAt,
              ds.last_login_at AS lastLoginAt, ds.revoked, ds.revoked_at AS revokedAt,
              u.email, u.full_name AS fullName, u.role, u.status AS userStatus
       FROM device_sessions ds
       LEFT JOIN users u ON u.id = ds.user_id
       ORDER BY ds.last_active_at DESC
       LIMIT 200`,
    );

    // ── Recent login history (every login event across all users) ──
    const [logins] = await db.query(
      `SELECT dlh.id, dlh.device_id AS deviceId, dlh.device_name AS deviceName,
              dlh.method, dlh.ip_address AS ipAddress, dlh.city, dlh.region, dlh.country,
              dlh.browser, dlh.os, dlh.asn, dlh.created_at AS createdAt,
              u.email, u.full_name AS fullName, u.role
       FROM device_login_history dlh
       LEFT JOIN users u ON u.id = dlh.user_id
       ORDER BY dlh.id DESC
       LIMIT 200`,
    );

    // ── Recent actions (audit trail of what users did) ──
    const [activities] = await db.query(
      `SELECT al.id, al.action, al.description, al.ip_address AS ipAddress,
              al.created_at AS createdAt,
              u.email, u.full_name AS fullName, u.role
       FROM activity_logs al
       LEFT JOIN users u ON u.id = al.user_id
       ORDER BY al.id DESC
       LIMIT 100`,
    );

    res.json({ stats, sessions, logins, activities });
  } catch (err) {
    console.error("Admin access error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ─── QR CODES ──────────────────────────────────────────────
const {
  generateQrWithLogo,
  encryptRestaurantId,
  decryptRestaurantId,
} = require("../../common/qr/qrWithLogo");

router.get("/qr/table/:number", auth, async (req, res) => {
  let restaurantId = null;
  try {
    const tableNumber = parseInt(req.params.number);
    if (!tableNumber || isNaN(tableNumber))
      return res.status(400).json({ error: "Invalid table number" });

    const requestedRestaurantId = parseInt(req.query.restaurant_id || "0", 10);
    if (requestedRestaurantId > 0) {
      if (req.user.role === "super_admin") {
        const [restaurant] = await db.query(
          "SELECT id FROM restaurants WHERE id = ? LIMIT 1",
          [requestedRestaurantId],
        );
        if (!restaurant.length) {
          return res.status(404).json({ error: "Restaurant not found" });
        }
        restaurantId = restaurant[0].id;
      } else {
        const [owned] = await db.query(
          "SELECT id FROM restaurants WHERE id = ? AND owner_id = ? LIMIT 1",
          [requestedRestaurantId, req.user.id],
        );
        if (!owned.length) {
          return res
            .status(404)
            .json({ error: "Restaurant not found or not owned by you" });
        }
        restaurantId = owned[0].id;
      }
    } else if (req.user.role !== "super_admin") {
      const [rows] = await db.query(
        "SELECT id FROM restaurants WHERE owner_id = ? ORDER BY id ASC LIMIT 1",
        [req.user.id],
      );
      if (rows.length) restaurantId = rows[0].id;
    }

    const frontendUrl =
      process.env.FRONTEND_URL || `${req.protocol}://${req.get("host")}`;

    // 🏪 Resolve the current restaurant logo FIRST (so cache is always fresh)
    let restaurantLogo = null;
    let restaurantSlug = null;
    if (restaurantId) {
      const [restRows] = await db.query(
        "SELECT logo_url, slug FROM restaurants WHERE id = ? LIMIT 1",
        [restaurantId],
      );
      if (restRows.length) {
        restaurantLogo = restRows[0].logo_url || null;
        restaurantSlug = restRows[0].slug || null;
      }
    }

    // Force regenerate even if a cached QR exists for this table
    const force = req.query.force === "1" || req.query.force === "true";

    // 🔍 Check if QR code already exists for this restaurant + table.
    // Once an owner has "made done" a table's QR, the SAME table number can
    // NOT be made again — the stored QR is always returned as-is (even if the
    // restaurant has a logo). Regenerating is only possible explicitly with
    // ?force=1 (used to refresh the embedded logo after a logo change), and
    // that path upserts the stored row instead of creating a duplicate.
    if (restaurantId && !force) {
      const [existing] = await db.query(
        "SELECT qr_data_url, qr_url, created_at FROM qr_codes WHERE restaurant_id = ? AND table_no = ?",
        [restaurantId, tableNumber],
      );
      if (existing.length) {
        return res.json({
          success: true,
          tableNumber,
          qrCode: existing[0].qr_data_url,
          url: existing[0].qr_url,
          alreadyExists: true,
          createdAt: existing[0].created_at,
        });
      }
    }

    let qrUrl = `${frontendUrl}/menu?table=${tableNumber}`;
    if (restaurantId && restaurantSlug) {
      qrUrl = `${frontendUrl}/menu/${encodeURIComponent(restaurantSlug)}?table=${tableNumber}`;
    } else if (restaurantId) {
      const encryptedToken = encryptRestaurantId(String(restaurantId));
      qrUrl += `&rid=${encodeURIComponent(encryptedToken)}`;
    }

    const darkColor = "#2d5a27";
    const lightColor = "#f5f0e8";

    if (req.query.format === "png") {
      const pngBuffer = await generateQrWithLogo(qrUrl, {
        width: 500,
        margin: 2,
        darkColor,
        lightColor,
        logoUrl: restaurantLogo,
        tableText: `តុលេខ ${tableNumber}`,
      });
      res.setHeader("Content-Type", "image/png");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="table-${tableNumber}.png"`,
      );
      return res.send(pngBuffer);
    }

    const pngBuffer = await generateQrWithLogo(qrUrl, {
      width: 500,
      margin: 2,
      darkColor,
      lightColor,
      logoUrl: restaurantLogo,
      tableText: `តុលេខ ${tableNumber}`,
    });
    const qrCodeDataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;

    // 💾 Store the QR code in the database (upsert) so later requests reuse it.
    // If the row already existed we are refreshing it (logo changed) → mark
    // `updated` so the UI doesn't show a misleading "already exists" warning.
    let alreadyExists = false;
    let updated = false;
    let createdAt = null;
    if (restaurantId) {
      const [existingRow] = await db.query(
        "SELECT created_at FROM qr_codes WHERE restaurant_id = ? AND table_no = ?",
        [restaurantId, tableNumber],
      );
      alreadyExists = existingRow.length > 0;
      updated = alreadyExists;
      createdAt = alreadyExists ? existingRow[0].created_at : null;
      await db.query(
        `INSERT INTO qr_codes (restaurant_id, table_no, qr_url, qr_data_url)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE qr_url = VALUES(qr_url), qr_data_url = VALUES(qr_data_url)`,
        [restaurantId, tableNumber, qrUrl, qrCodeDataUrl],
      );
    }

    res.json({
      success: true,
      tableNumber,
      qrCode: qrCodeDataUrl,
      url: qrUrl,
      alreadyExists,
      updated,
      createdAt,
    });
  } catch (error) {
    console.error("QR generation error:", error.message);
    // If qr_codes table doesn't exist yet, fall back to just generating
    if (error.code === "ER_NO_SUCH_TABLE") {
      try {
        const tableNumber = parseInt(req.params.number);
        const frontendUrl =
          process.env.FRONTEND_URL || `${req.protocol}://${req.get("host")}`;
        let qrUrl = `${frontendUrl}/menu?table=${tableNumber}`;
        if (restaurantId) {
          const [rows] = await db.query(
            "SELECT slug FROM restaurants WHERE id = ? LIMIT 1",
            [restaurantId],
          );
          const slug = rows[0]?.slug;
          if (slug) {
            qrUrl = `${frontendUrl}/menu/${encodeURIComponent(slug)}?table=${tableNumber}`;
          } else {
            const encryptedToken = encryptRestaurantId(String(restaurantId));
            qrUrl += `&rid=${encodeURIComponent(encryptedToken)}`;
          }
        }
        // Include the restaurant logo dynamically in the fallback too
        let restaurantLogo = null;
        if (restaurantId) {
          const [restRows] = await db.query(
            "SELECT logo_url FROM restaurants WHERE id = ?",
            [restaurantId],
          );
          if (restRows.length && restRows[0].logo_url) {
            restaurantLogo = restRows[0].logo_url;
          }
        }
        const pngBuffer = await generateQrWithLogo(qrUrl, {
          width: 500,
          margin: 2,
          darkColor: "#2d5a27",
          lightColor: "#f5f0e8",
          logoUrl: restaurantLogo,
          tableText: `តុលេខ ${tableNumber}`,
        });
        const qrCodeDataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;
        return res.json({
          success: true,
          tableNumber,
          qrCode: qrCodeDataUrl,
          url: qrUrl,
          alreadyExists: false,
        });
      } catch (fallbackErr) {
        return res.status(500).json({ error: "Failed to generate QR code" });
      }
    }
    res.status(500).json({ error: "Failed to generate QR code" });
  }
});

// ─── SAVED QR CODES (owner) ────────────────────────────────
// Every generated table QR is stored in `qr_codes`. These endpoints let the
// owner browse / search / preview / download the QRs they already made.
// A table number that was "made done" can never be generated again —
// see /qr/table/:number above which always returns the stored QR.

// GET /api/qr/codes?restaurant_id=X&search=12 — metadata list of saved QRs
router.get("/qr/codes", auth, async (req, res) => {
  try {
    const requested = parseInt(req.query.restaurant_id || 0);
    let ids;
    if (req.user.role === "super_admin") {
      ids = requested ? [requested] : null; // null = every restaurant
    } else {
      const [owned] = await db.query(
        "SELECT id FROM restaurants WHERE owner_id = ?",
        [req.user.id],
      );
      const ownedIds = owned.map((r) => r.id);
      if (requested) {
        if (!ownedIds.includes(requested))
          return res
            .status(404)
            .json({ error: "Restaurant not found or not owned by you" });
        ids = [requested];
      } else {
        ids = ownedIds;
      }
    }
    if (ids && !ids.length) return res.json([]);

    // Search is by table number (digits only, partial match allowed)
    const search = String(req.query.search || "").replace(/[^0-9]/g, "");
    let sql =
      "SELECT id, restaurant_id, table_no, qr_url, created_at FROM qr_codes";
    const where = [];
    const params = [];
    if (ids) {
      where.push("restaurant_id IN (?)");
      params.push(ids);
    }
    if (search) {
      where.push("CAST(table_no AS CHAR) LIKE ?");
      params.push(`%${search}%`);
    }
    if (where.length) sql += " WHERE " + where.join(" AND ");
    sql += " ORDER BY table_no ASC";
    const [rows] = await db.query(sql, params);
    res.json(rows);
  } catch (err) {
    if (err.code === "ER_NO_SUCH_TABLE") return res.json([]);
    console.error("Saved QR list error:", err.message);
    res.status(500).json({ error: "Failed to load saved QR codes" });
  }
});

// GET /api/qr/codes/:tableNo?restaurant_id=X — one saved QR (with image data
// URL) used by the admin UI for preview and download.
router.get("/qr/codes/:tableNo", auth, async (req, res) => {
  try {
    const tableNo = parseInt(req.params.tableNo);
    if (!tableNo || isNaN(tableNo))
      return res.status(400).json({ error: "Invalid table number" });

    const requested = parseInt(req.query.restaurant_id || 0);
    let ids;
    if (req.user.role === "super_admin") {
      ids = requested ? [requested] : null;
    } else {
      const [owned] = await db.query(
        "SELECT id FROM restaurants WHERE owner_id = ?",
        [req.user.id],
      );
      const ownedIds = owned.map((r) => r.id);
      if (requested) {
        if (!ownedIds.includes(requested))
          return res
            .status(404)
            .json({ error: "Restaurant not found or not owned by you" });
        ids = [requested];
      } else {
        ids = ownedIds;
      }
    }
    if (ids && !ids.length)
      return res.status(404).json({ error: "QR code not found" });

    let sql =
      "SELECT id, restaurant_id, table_no, qr_url, qr_data_url, created_at FROM qr_codes WHERE table_no = ?";
    const params = [tableNo];
    if (ids) {
      sql += " AND restaurant_id IN (?)";
      params.push(ids);
    }
    const [rows] = await db.query(sql, params);
    if (!rows.length)
      return res.status(404).json({ error: "QR code not found" });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === "ER_NO_SUCH_TABLE")
      return res.status(404).json({ error: "QR code not found" });
    console.error("Saved QR get error:", err.message);
    res.status(500).json({ error: "Failed to load QR code" });
  }
});

// DELETE /api/qr/codes/:tableNo?restaurant_id=X — owner deletes a saved QR.
// After deletion the table number is free again and can be generated anew.
router.delete("/qr/codes/:tableNo", auth, async (req, res) => {
  try {
    const tableNo = parseInt(req.params.tableNo);
    if (!tableNo || isNaN(tableNo))
      return res.status(400).json({ error: "Invalid table number" });

    const requested = parseInt(req.query.restaurant_id || 0);
    let ids;
    if (req.user.role === "super_admin") {
      ids = requested ? [requested] : null;
    } else {
      const [owned] = await db.query(
        "SELECT id FROM restaurants WHERE owner_id = ?",
        [req.user.id],
      );
      const ownedIds = owned.map((r) => r.id);
      if (requested) {
        if (!ownedIds.includes(requested))
          return res
            .status(404)
            .json({ error: "Restaurant not found or not owned by you" });
        ids = [requested];
      } else {
        ids = ownedIds;
      }
    }
    if (ids && !ids.length)
      return res.status(404).json({ error: "QR code not found" });

    let sql = "DELETE FROM qr_codes WHERE table_no = ?";
    const params = [tableNo];
    if (ids) {
      sql += " AND restaurant_id IN (?)";
      params.push(ids);
    }
    const [result] = await db.query(sql, params);
    if (!result.affectedRows)
      return res.status(404).json({ error: "QR code not found" });
    res.json({ success: true, message: "QR code deleted" });
  } catch (err) {
    if (err.code === "ER_NO_SUCH_TABLE")
      return res.status(404).json({ error: "QR code not found" });
    console.error("Saved QR delete error:", err.message);
    res.status(500).json({ error: "Failed to delete QR code" });
  }
});

// GET /api/qr/decrypt - Decrypt restaurant token
router.get("/qr/decrypt", softAuth, (req, res) => {
  try {
    const token = req.query.rid || req.query.token;
    if (!token) {
      return res.status(400).json({ error: "Missing token" });
    }

    const decrypted = decryptRestaurantId(token);
    if (!decrypted) {
      return res.status(400).json({ error: "Invalid or expired token" });
    }

    res.json({ restaurantId: decrypted });
  } catch (error) {
    res.status(500).json({ error: "Failed to decrypt token" });
  }
});

// GET /api/restaurants/share-link/:id - Generate shareable link with encrypted token
router.get("/restaurants/share-link/:id", auth, async (req, res) => {
  try {
    const restaurantId = parseInt(req.params.id);
    if (isNaN(restaurantId)) {
      return res.status(400).json({ error: "Invalid restaurant ID" });
    }

    if (req.user.role !== "super_admin") {
      const [owned] = await db.query(
        "SELECT id FROM restaurants WHERE id = ? AND owner_id = ? LIMIT 1",
        [restaurantId, req.user.id],
      );
      if (!owned.length) {
        return res
          .status(404)
          .json({ error: "Restaurant not found or not owned by you" });
      }
    }

    const [restaurants] = await db.query(
      "SELECT slug FROM restaurants WHERE id = ? LIMIT 1",
      [restaurantId],
    );
    if (!restaurants.length) {
      return res.status(404).json({ error: "Restaurant not found" });
    }

    const encryptedToken = encryptRestaurantId(restaurantId);
    const frontendUrl =
      process.env.FRONTEND_URL || `${req.protocol}://${req.get("host")}`;
    const slug = restaurants[0].slug;
    const shareLink = slug
      ? `${frontendUrl}/menu/${encodeURIComponent(slug)}`
      : `${frontendUrl}/menu?rid=${encodeURIComponent(encryptedToken)}`;

    res.json({ shareLink, slug, token: encryptedToken });
  } catch (error) {
    res.status(500).json({ error: "Failed to generate share link" });
  }
});

// ─── WEB PUSH (VAPID) ──────────────────────────────────────
// Browser push subscriptions for "New order" alerts that reach the
// owner's device even when the dashboard tab is closed.

// GET /api/push/public-key — the VAPID public key the browser needs to subscribe.
router.get("/push/public-key", auth, (req, res) => {
  res.json({ key: process.env.VAPID_PUBLIC_KEY || null });
});

// POST /api/push/subscribe — save/refresh a PushSubscription for this user.
router.post("/push/subscribe", auth, async (req, res) => {
  try {
    const sub = req.body?.subscription;
    const keys = sub?.keys || {};
    if (!sub?.endpoint || !keys.p256dh || !keys.auth) {
      return res.status(400).json({ error: "Invalid subscription" });
    }
    const endpoint = String(sub.endpoint).slice(0, 768);
    await db.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE user_id = VALUES(user_id),
         p256dh = VALUES(p256dh), auth = VALUES(auth),
         user_agent = VALUES(user_agent)`,
      [
        req.user.id,
        endpoint,
        String(keys.p256dh),
        String(keys.auth),
        (req.headers["user-agent"] || "").slice(0, 255) || null,
      ],
    );
    logActivity({
      userId: req.user.id,
      action: "push_subscribe",
      description: "Push notifications enabled on a device",
      ipAddress: req.ip,
    });
    res.json({ success: true });
  } catch (err) {
    console.error("Push subscribe error:", err.message);
    res.status(500).json({ error: "Failed to save subscription" });
  }
});

// POST /api/push/unsubscribe — remove a subscription (endpoint in body).
router.post("/push/unsubscribe", auth, async (req, res) => {
  try {
    const endpoint = req.body?.endpoint;
    if (!endpoint) return res.status(400).json({ error: "Missing endpoint" });
    await db.query("DELETE FROM push_subscriptions WHERE endpoint = ?", [
      String(endpoint).slice(0, 768),
    ]);
    res.json({ success: true });
  } catch (err) {
    console.error("Push unsubscribe error:", err.message);
    res.status(500).json({ error: "Failed to remove subscription" });
  }
});

// POST /api/push/test — send a test push to every device of this user.
router.post("/push/test", auth, async (req, res) => {
  try {
    if (!webpushSvc.isConfigured())
      return res
        .status(501)
        .json({ error: "Push not configured on the server" });
    await webpushSvc.sendToUser(req.user.id, {
      title: "🔔 Digital Menu",
      body: "Test push — notifications are working on this device!",
      tag: "push-test",
      url: "/dashboard",
    });
    res.json({ success: true });
  } catch (err) {
    console.error("Push test error:", err.message);
    res.status(500).json({ error: "Failed to send test push" });
  }
});

module.exports = router;
