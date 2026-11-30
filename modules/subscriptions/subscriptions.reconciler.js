const { reconcilePendingPayments } = require("./subscriptionPayment.service");

const RECONCILIATION_INTERVAL_MS = 30 * 1000;
let reconciliationRunning = false;

async function runReconciliation() {
  if (reconciliationRunning) return;
  reconciliationRunning = true;
  try {
    await reconcilePendingPayments();
  } catch (error) {
    console.error("Subscription payment reconciliation cycle failed:", error.message);
  } finally {
    reconciliationRunning = false;
  }
}

function startSubscriptionReconciler() {
  if (!process.env.BAKONG_TOKEN || !process.env.BAKONG_ACCOUNT_ID) {
    console.warn("Subscription payment reconciliation is disabled because Bakong credentials are missing");
    return;
  }
  void runReconciliation();
  const timer = setInterval(runReconciliation, RECONCILIATION_INTERVAL_MS);
  timer.unref();
}

module.exports = { startSubscriptionReconciler };
