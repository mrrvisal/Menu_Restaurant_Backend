const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../../config/db");
const { getPlan } = require("./subscriptions.plans");
const { grantPaidPlan } = require("./adminPlanGrant.service");

function installConnection({ role = "owner", unresolvedPayment = false } = {}) {
  const calls = [];
  const state = { committed: false, rolledBack: false, released: false };
  const previousGetConnection = db.getConnection;

  db.getConnection = async () => ({
    async beginTransaction() {},
    async commit() {
      state.committed = true;
    },
    async rollback() {
      state.rolledBack = true;
    },
    release() {
      state.released = true;
    },
    async query(sql, params) {
      const normalizedSql = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalizedSql, params });
      if (normalizedSql.startsWith("SELECT id, role FROM users")) {
        return [[{ id: 7, role }], []];
      }
      if (normalizedSql.startsWith("SELECT id FROM subscriptions")) {
        return [unresolvedPayment ? [{ id: 12 }] : [], []];
      }
      if (normalizedSql.startsWith("INSERT INTO subscriptions")) {
        return [{ insertId: 88 }, []];
      }
      if (normalizedSql.startsWith("SELECT id, plan_id, status, payment_status")) {
        return [[{
          id: 88,
          plan_id: "basic",
          status: "active",
          payment_status: "not_required",
          starts_at: new Date("2026-01-01T00:00:00.000Z"),
          expires_at: new Date("2026-01-31T00:00:00.000Z"),
        }], []];
      }
      return [{ affectedRows: 1 }, []];
    },
  });

  return () => {
    db.getConnection = previousGetConnection;
    return { calls, state };
  };
}

test("admin grant replaces active and scheduled plans without recording a payment", async () => {
  const restore = installConnection();
  try {
    const subscription = await grantPaidPlan(7, getPlan("basic"));
    const { calls, state } = restore();
    assert.equal(subscription.id, 88);
    assert.equal(subscription.payment_status, "not_required");
    assert.equal(state.committed, true);
    assert.equal(state.rolledBack, false);
    assert.equal(state.released, true);
    assert.ok(calls.some(({ sql }) => sql.includes("SET status = 'expired', expires_at = NOW()")));
    assert.ok(calls.some(({ sql }) => sql.includes("SET status = 'cancelled'")));
    const insert = calls.find(({ sql }) => sql.startsWith("INSERT INTO subscriptions"));
    assert.match(insert.sql, /'active', 'not_required', 0/);
    assert.deepEqual(insert.params.slice(0, 3), [7, "basic", "USD"]);
    assert.ok(insert.params[3] instanceof Date);
    assert.ok(insert.params[4] instanceof Date);
  } finally {
    restore();
  }
});

test("admin grant is rejected while a payment can still be reconciled", async () => {
  const restore = installConnection({ unresolvedPayment: true });
  try {
    await assert.rejects(
      grantPaidPlan(7, getPlan("basic")),
      { code: "UNRESOLVED_PAYMENT" },
    );
    const { calls, state } = restore();
    assert.equal(state.committed, false);
    assert.equal(state.rolledBack, true);
    assert.equal(state.released, true);
    assert.equal(calls.some(({ sql }) => sql.startsWith("INSERT INTO subscriptions")), false);
  } finally {
    restore();
  }
});

test("admin grant is restricted to owner accounts", async () => {
  const restore = installConnection({ role: "super_admin" });
  try {
    await assert.rejects(
      grantPaidPlan(7, getPlan("basic")),
      { code: "NOT_AN_OWNER" },
    );
    const { calls, state } = restore();
    assert.equal(state.rolledBack, true);
    assert.equal(state.released, true);
    assert.equal(calls.some(({ sql }) => sql.startsWith("INSERT INTO subscriptions")), false);
  } finally {
    restore();
  }
});
