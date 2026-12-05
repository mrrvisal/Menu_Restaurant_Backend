const { reconcilePendingPayments } = require("./subscriptionPayment.service");
const db = require("../../config/db");

const RECONCILIATION_INTERVAL_MS = 30 * 1000;
let reconciliationRunning = false;

async function reconcileSubscriptionLifecycle() {
  await db.query(
    `UPDATE subscriptions
     SET status = 'expired',
         payment_status = CASE
           WHEN payment_status IN ('paid', 'not_required') THEN payment_status
           ELSE 'failed'
         END
     WHERE (status IN ('active', 'scheduled') AND expires_at IS NOT NULL AND expires_at <= NOW())
        OR (status = 'pending' AND created_at <= DATE_SUB(NOW(), INTERVAL 3 MINUTE))`,
  );
  await db.query(
    `UPDATE subscriptions
     SET status = 'active'
     WHERE status = 'scheduled' AND starts_at IS NOT NULL AND starts_at <= NOW()
       AND (expires_at IS NULL OR expires_at > NOW())`,
  );
}

async function runReconciliation() {
  if (reconciliationRunning) return;
  reconciliationRunning = true;
  try {
    await reconcileSubscriptionLifecycle();
    if (process.env.BAKONG_TOKEN && process.env.BAKONG_ACCOUNT_ID) {
      await reconcilePendingPayments();
    }
  } catch (error) {
    console.error("Subscription payment reconciliation cycle failed:", error.message);
  } finally {
    reconciliationRunning = false;
  }
}

function startSubscriptionReconciler() {
  if (!process.env.BAKONG_TOKEN || !process.env.BAKONG_ACCOUNT_ID) {
    console.warn("Bakong payment reconciliation is disabled because credentials are missing; subscription expiry checks remain enabled");
  }
  void runReconciliation();
  const timer = setInterval(runReconciliation, RECONCILIATION_INTERVAL_MS);
  timer.unref();
}

module.exports = { reconcileSubscriptionLifecycle, startSubscriptionReconciler };
