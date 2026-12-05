const db = require("../../config/db");

function grantError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function grantPaidPlan(userId, plan) {
  const connection = await db.getConnection();
  let transactionStarted = false;
  try {
    await connection.beginTransaction();
    transactionStarted = true;

    const [users] = await connection.query(
      "SELECT id, role FROM users WHERE id = ? FOR UPDATE",
      [userId],
    );
    if (!users.length) {
      throw grantError("USER_NOT_FOUND", "User not found");
    }
    if (users[0].role !== "owner") {
      throw grantError("NOT_AN_OWNER", "Only owner accounts can receive a paid plan");
    }

    const [unresolvedPayments] = await connection.query(
      `SELECT id FROM subscriptions
       WHERE user_id = ? AND plan_id <> 'free' AND expires_at IS NULL
         AND (
           status = 'review'
           OR (
             status IN ('pending', 'expired', 'cancelled')
             AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
           )
         )
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [userId],
    );
    if (unresolvedPayments.length) {
      throw grantError(
        "UNRESOLVED_PAYMENT",
        "Resolve the user's pending payment before granting a plan",
      );
    }

    await connection.query(
      `UPDATE subscriptions
       SET status = 'expired', expires_at = NOW()
       WHERE user_id = ? AND plan_id <> 'free' AND status = 'active'`,
      [userId],
    );
    await connection.query(
      `UPDATE subscriptions
       SET status = 'cancelled'
       WHERE user_id = ? AND plan_id <> 'free' AND status = 'scheduled'`,
      [userId],
    );

    const startsAt = new Date();
    const expiresAt = new Date(
      startsAt.getTime() + plan.periodDays * 24 * 60 * 60 * 1000,
    );
    const [result] = await connection.query(
      `INSERT INTO subscriptions
       (user_id, plan_id, status, payment_status, amount, currency, starts_at, expires_at)
       VALUES (?, ?, 'active', 'not_required', 0, ?, ?, ?)`,
      [userId, plan.id, plan.currency, startsAt, expiresAt],
    );
    const [subscriptions] = await connection.query(
      `SELECT id, plan_id, status, payment_status, starts_at, expires_at
       FROM subscriptions WHERE id = ?`,
      [result.insertId],
    );

    await connection.commit();
    transactionStarted = false;
    return subscriptions[0];
  } finally {
    try {
      if (transactionStarted) await connection.rollback();
    } finally {
      connection.release();
    }
  }
}

module.exports = { grantPaidPlan };
