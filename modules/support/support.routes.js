const express = require("express");
const { auth, requireOwner, requireSuperAdmin } = require("../../common/middleware/auth");
const { logActivity } = require("../../common/audit/audit");
const db = require("../../config/db");

const router = express.Router();
const STATUSES = ["open", "in_progress", "resolved"];
const PRIORITIES = ["low", "normal", "high", "urgent"];
const CATEGORIES = ["account", "billing", "menu", "orders", "technical", "other"];

function boundedInt(value, fallback, max) {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, max)
    : fallback;
}

router.get("/support/tickets", auth, requireOwner, async (req, res) => {
  const page = boundedInt(req.query.page, 1, 100000);
  const limit = boundedInt(req.query.limit, 20, 100);
  const offset = (page - 1) * limit;

  try {
    const [[{ total }]] = await db.query(
      "SELECT COUNT(*) AS total FROM support_tickets WHERE owner_id = ?",
      [req.user.id],
    );
    const [tickets] = await db.query(
      `SELECT id, restaurant_id AS restaurantId, subject, category, priority,
              message, status, created_at AS createdAt, updated_at AS updatedAt
       FROM support_tickets
       WHERE owner_id = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      [req.user.id, limit, offset],
    );
    res.json({
      tickets,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Owner support tickets error:", err);
    res.status(500).json({ error: "Could not load support tickets" });
  }
});

router.post("/support/tickets", auth, requireOwner, async (req, res) => {
  const subject = typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
  const message = typeof req.body?.message === "string" ? req.body.message.trim() : "";
  const category = CATEGORIES.includes(req.body?.category) ? req.body.category : null;
  const priority = ["normal", "high"].includes(req.body?.priority) ? req.body.priority : "normal";
  const restaurantId = req.body?.restaurantId == null || req.body.restaurantId === ""
    ? null
    : Number(req.body.restaurantId);

  if (!subject || subject.length > 150 || !message || message.length > 5000 || !category) {
    return res.status(400).json({ error: "Enter a subject, category and message (up to 5000 characters)" });
  }
  if (restaurantId !== null && (!Number.isSafeInteger(restaurantId) || restaurantId < 1)) {
    return res.status(400).json({ error: "Invalid restaurant" });
  }

  try {
    if (restaurantId !== null) {
      const [restaurants] = await db.query(
        "SELECT id FROM restaurants WHERE id = ? AND owner_id = ?",
        [restaurantId, req.user.id],
      );
      if (!restaurants.length) return res.status(404).json({ error: "Restaurant not found" });
    }

    const [result] = await db.query(
      `INSERT INTO support_tickets
         (owner_id, restaurant_id, subject, category, priority, message)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [req.user.id, restaurantId, subject, category, priority, message],
    );
    res.status(201).json({ success: true, id: result.insertId });
  } catch (err) {
    console.error("Create support ticket error:", err);
    res.status(500).json({ error: "Could not submit support ticket" });
  }
});

router.get("/admin/support/tickets/summary", auth, requireSuperAdmin, async (_req, res) => {
  try {
    const [[summary]] = await db.query(
      `SELECT
         SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open,
         SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS inProgress,
         SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved,
         SUM(CASE WHEN status <> 'resolved' THEN 1 ELSE 0 END) AS unresolved
       FROM support_tickets`,
    );
    res.json({
      open: Number(summary.open) || 0,
      inProgress: Number(summary.inProgress) || 0,
      resolved: Number(summary.resolved) || 0,
      unresolved: Number(summary.unresolved) || 0,
    });
  } catch (err) {
    console.error("Support ticket summary error:", err);
    res.status(500).json({ error: "Could not load support summary" });
  }
});

router.get("/admin/support/tickets", auth, requireSuperAdmin, async (req, res) => {
  const page = boundedInt(req.query.page, 1, 100000);
  const limit = boundedInt(req.query.limit, 25, 100);
  const offset = (page - 1) * limit;
  const status = STATUSES.includes(req.query.status) ? req.query.status : "";
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const conditions = [];
  const params = [];

  if (status) {
    conditions.push("st.status = ?");
    params.push(status);
  }
  if (search) {
    conditions.push("(st.subject LIKE ? OR st.message LIKE ? OR u.email LIKE ? OR r.name LIKE ?)");
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }
  const whereSql = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  try {
    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total
       FROM support_tickets st
       LEFT JOIN users u ON u.id = st.owner_id
       LEFT JOIN restaurants r ON r.id = st.restaurant_id
       ${whereSql}`,
      params,
    );
    const [tickets] = await db.query(
      `SELECT st.id, st.owner_id AS ownerId, st.restaurant_id AS restaurantId,
              st.subject, st.category, st.priority, st.message, st.status,
              st.internal_note AS internalNote, st.created_at AS createdAt,
              st.updated_at AS updatedAt, u.email, u.full_name AS fullName,
              r.name AS restaurantName
       FROM support_tickets st
       LEFT JOIN users u ON u.id = st.owner_id
       LEFT JOIN restaurants r ON r.id = st.restaurant_id
       ${whereSql}
       ORDER BY FIELD(st.status, 'open', 'in_progress', 'resolved'),
                FIELD(st.priority, 'urgent', 'high', 'normal', 'low'),
                st.updated_at DESC, st.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    res.json({
      tickets,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error("Admin support tickets error:", err);
    res.status(500).json({ error: "Could not load support tickets" });
  }
});

router.patch("/admin/support/tickets/:id", auth, requireSuperAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ error: "Invalid ticket ID" });
  }
  const { status, priority, internalNote } = req.body || {};
  if (status !== undefined && !STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid ticket status" });
  }
  if (priority !== undefined && !PRIORITIES.includes(priority)) {
    return res.status(400).json({ error: "Invalid ticket priority" });
  }
  if (internalNote !== undefined && (typeof internalNote !== "string" || internalNote.length > 5000)) {
    return res.status(400).json({ error: "Internal note must be 5000 characters or fewer" });
  }
  if (status === undefined && priority === undefined && internalNote === undefined) {
    return res.status(400).json({ error: "No ticket changes provided" });
  }

  try {
    const [rows] = await db.query("SELECT id FROM support_tickets WHERE id = ?", [id]);
    if (!rows.length) return res.status(404).json({ error: "Support ticket not found" });

    const updates = [];
    const values = [];
    if (status !== undefined) {
      updates.push("status = ?");
      values.push(status);
    }
    if (priority !== undefined) {
      updates.push("priority = ?");
      values.push(priority);
    }
    if (internalNote !== undefined) {
      updates.push("internal_note = ?");
      values.push(internalNote.trim() || null);
    }
    values.push(id);
    await db.query(`UPDATE support_tickets SET ${updates.join(", ")} WHERE id = ?`, values);

    logActivity({
      userId: req.user.id,
      action: "support_ticket_updated",
      description: `Updated support ticket #${id}`,
      ipAddress: req.ip,
    });
    res.json({ success: true });
  } catch (err) {
    console.error("Update support ticket error:", err);
    res.status(500).json({ error: "Could not update support ticket" });
  }
});

module.exports = router;
