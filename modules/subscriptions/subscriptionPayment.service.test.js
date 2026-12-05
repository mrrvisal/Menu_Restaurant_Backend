const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../../config/db");
const { activateSubscription } = require("./subscriptionPayment.service");

test("manual payment approval can reuse subscription activation without a Bakong hash", async () => {
  const previousGetConnection = db.getConnection;
  const calls = [];
  const state = { committed: false, released: false };
  const subscription = {
    id: 45,
    user_id: 7,
    plan_id: "basic",
    status: "pending",
    payment_status: "pending",
    amount: "0.01",
    currency: "USD",
    expires_at: null,
  };

  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {
      state.committed = true;
    },
    async rollback() {},
    release() {
      state.released = true;
    },
    async query(sql, params) {
      const normalizedSql = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalizedSql, params });
      if (normalizedSql === "SELECT user_id FROM subscriptions WHERE id = ?") {
        return [[{ user_id: subscription.user_id }], []];
      }
      if (normalizedSql === "SELECT * FROM subscriptions WHERE id = ? FOR UPDATE") {
        return [[subscription], []];
      }
      if (normalizedSql.startsWith("SELECT id, plan_id, status, expires_at")) {
        return [[], []];
      }
      if (normalizedSql === "SELECT * FROM subscriptions WHERE id = ?") {
        return [[{
          ...subscription,
          status: "active",
          payment_status: "paid",
        }], []];
      }
      return [{ affectedRows: 1 }, []];
    },
  });

  try {
    const result = await activateSubscription(subscription.id, null);
    const update = calls.find(({ sql }) => sql.startsWith("UPDATE subscriptions"));

    assert.equal(result.status, "active");
    assert.equal(result.payment_status, "paid");
    assert.equal(state.committed, true);
    assert.equal(state.released, true);
    assert.equal(update.params[0], "active");
    assert.equal(update.params[3], null);
    assert.equal(update.params[4], subscription.id);
  } finally {
    db.getConnection = previousGetConnection;
  }
});
