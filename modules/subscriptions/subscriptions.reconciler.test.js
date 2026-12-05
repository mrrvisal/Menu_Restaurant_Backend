const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../../config/db");
const { reconcileSubscriptionLifecycle } = require("./subscriptions.reconciler");

test("subscription expiry keeps no-charge plan grants marked not_required", async () => {
  const previousQuery = db.query;
  const statements = [];
  db.query = async (sql) => {
    statements.push(sql);
    return [{ affectedRows: 0 }, []];
  };

  try {
    await reconcileSubscriptionLifecycle();
    assert.match(
      statements[0],
      /WHEN payment_status IN \('paid', 'not_required'\) THEN payment_status/,
    );
    assert.equal(statements.length, 2);
  } finally {
    db.query = previousQuery;
  }
});
