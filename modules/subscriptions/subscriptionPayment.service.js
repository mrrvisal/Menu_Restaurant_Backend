const axios = require("axios");
const db = require("../../config/db");
const { verifyBakongTransaction } = require("./subscriptionPaymentVerification");
const { getPlan } = require("./subscriptions.plans");

const PAYMENT_TTL_MS = 3 * 60 * 1000;
const MAX_RECONCILIATION_AGE_HOURS = 24;
const BAKONG_API_URL = (process.env.BAKONG_API_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, "");
const BAKONG_TOKEN = process.env.BAKONG_TOKEN || "";
const BAKONG_ACCOUNT = process.env.BAKONG_ACCOUNT_ID || "";

function paymentStatus(subscription) {
  if (!subscription) return "NOT_FOUND";
  if (subscription.status === "review" || subscription.payment_status === "review") return "REVIEW";
  if (subscription.status === "active" || subscription.status === "scheduled") return "PAID";
  if (subscription.status === "cancelled") return "CANCELLED";
  if (subscription.status === "expired") return "EXPIRED";
  return "UNPAID";
}

async function getSubscription(id) {
  const [rows] = await db.query("SELECT * FROM subscriptions WHERE id = ? LIMIT 1", [id]);
  return rows[0] || null;
}

const CHECK_ERRORS = {
  BAKONG_NOT_CONFIGURED: {
    retryable: false,
    error: "Bakong payment verification is not configured",
  },
  BAKONG_TOKEN_REJECTED: {
    retryable: false,
    error: "Bakong rejected the API token. Check BAKONG_TOKEN and restart the backend.",
  },
  BAKONG_API_URL_INVALID: {
    retryable: false,
    error: "Bakong API endpoint was not found. Check BAKONG_API_URL and restart the backend.",
  },
  BAKONG_DAILY_LIMIT_EXCEEDED: {
    retryable: false,
    error: "Bakong's daily verification request limit has been reached. Please try again tomorrow.",
  },
  BAKONG_PAYMENT_UNAVAILABLE: {
    retryable: true,
    error: "Bakong could not verify this payment yet. Please retry.",
  },
};

async function deferNextCheck(subscriptionId, delayMs, errorCode) {
  const nextCheckAt = new Date(Date.now() + delayMs);
  await db.query(
    "UPDATE subscriptions SET next_check_at = ?, last_check_error = ? WHERE id = ?",
    [nextCheckAt, errorCode, subscriptionId],
  );
  return nextCheckAt.toISOString();
}

function deferredCheckError(subscription) {
  const details = CHECK_ERRORS[subscription?.last_check_error];
  if (!details) return null;
  return {
    status: "ERROR",
    code: subscription.last_check_error,
    retryable: details.retryable,
    retryAt: subscription.next_check_at || null,
    error: details.error,
  };
}

async function activateSubscription(subscriptionId, transactionHash) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [ownerRows] = await connection.query(
      "SELECT user_id FROM subscriptions WHERE id = ?",
      [subscriptionId],
    );
    if (!ownerRows.length) {
      await connection.rollback();
      return null;
    }
    await connection.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [ownerRows[0].user_id]);
    const [subscriptionRows] = await connection.query(
      "SELECT * FROM subscriptions WHERE id = ? FOR UPDATE",
      [subscriptionId],
    );
    const subscription = subscriptionRows[0];
    if (!subscription) {
      await connection.rollback();
      return null;
    }
    if (subscription.status === "active" || subscription.status === "scheduled") {
      await connection.commit();
      return subscription;
    }
    if (
      subscription.expires_at ||
      !["pending", "expired", "cancelled", "review"].includes(subscription.status)
    ) {
      await connection.commit();
      return subscription;
    }

    const plan = getPlan(subscription.plan_id);
    if (!plan?.periodDays) {
      await connection.rollback();
      await db.query(
        `UPDATE subscriptions
         SET status = 'review', payment_status = 'review', last_checked_at = NOW(),
             next_check_at = DATE_ADD(NOW(), INTERVAL 6 HOUR),
             last_check_error = 'invalid_plan'
         WHERE id = ? AND status IN ('pending', 'expired', 'cancelled', 'review') AND expires_at IS NULL`,
        [subscriptionId],
      );
      console.warn("Paid Bakong transaction references an invalid subscription plan", {
        subscriptionId,
      });
      return getSubscription(subscriptionId);
    }
    const [activeRows] = await connection.query(
      `SELECT id, plan_id, status, expires_at
       FROM subscriptions
       WHERE user_id = ? AND status IN ('active', 'scheduled') AND plan_id <> 'free'
         AND expires_at IS NOT NULL AND expires_at > NOW()
       ORDER BY expires_at DESC, id DESC
       FOR UPDATE`,
      [subscription.user_id],
    );
    const now = Date.now();
    const currentEnd = activeRows[0]?.expires_at
      ? new Date(activeRows[0].expires_at).getTime()
      : 0;
    const currentSubscription = activeRows.find((row) => row.status === "active");
    const currentPlan = getPlan(currentSubscription?.plan_id);
    const startsAtMs = Math.max(now, currentEnd);
    const isDowngrade =
      currentPlan && plan.rank < currentPlan.rank && currentEnd > now;
    const startsAt = new Date(isDowngrade ? currentEnd : now);
    const expiresAt = new Date(
      startsAtMs + plan.periodDays * 24 * 60 * 60 * 1000,
    );
    await connection.query(
      `UPDATE subscriptions
       SET status = ?, payment_status = 'paid', starts_at = ?, expires_at = ?,
           bakong_transaction_hash = ?, last_checked_at = NOW()
       WHERE id = ?`,
      [isDowngrade ? "scheduled" : "active", startsAt, expiresAt, transactionHash, subscriptionId],
    );
    const [updatedRows] = await connection.query(
      "SELECT * FROM subscriptions WHERE id = ?",
      [subscriptionId],
    );
    await connection.commit();
    return updatedRows[0];
  } catch (error) {
    await connection.rollback();
    if (error.code === "ER_DUP_ENTRY") {
      await db.query(
        `UPDATE subscriptions
         SET status = 'review', payment_status = 'review', last_checked_at = NOW(),
             next_check_at = DATE_ADD(NOW(), INTERVAL 6 HOUR),
             last_check_error = 'duplicate_transaction'
         WHERE id = ? AND status IN ('pending', 'expired', 'cancelled', 'review') AND expires_at IS NULL`,
        [subscriptionId],
      );
      console.warn("Bakong transaction reference was already used; subscription requires review", {
        subscriptionId,
      });
      return getSubscription(subscriptionId);
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function reconcilePayment(subscriptionId) {
  const [claim] = await db.query(
    `UPDATE subscriptions
     SET last_checked_at = NOW(), next_check_at = NULL, last_check_error = NULL
     WHERE id = ? AND status IN ('pending', 'expired', 'cancelled', 'review')
       AND expires_at IS NULL
       AND (status = 'review' OR created_at >= DATE_SUB(NOW(), INTERVAL ${MAX_RECONCILIATION_AGE_HOURS} HOUR))
       AND (next_check_at IS NULL OR next_check_at <= NOW())
       AND (
         (status = 'review' AND (
           last_checked_at IS NULL
           OR last_checked_at < DATE_SUB(NOW(), INTERVAL 1 MINUTE)
         ))
         OR (status <> 'review' AND (
           last_checked_at IS NULL
           OR last_checked_at < CASE
             WHEN created_at > DATE_SUB(NOW(), INTERVAL 5 MINUTE)
               THEN DATE_SUB(NOW(), INTERVAL 20 SECOND)
             WHEN created_at > DATE_SUB(NOW(), INTERVAL 30 MINUTE)
               THEN DATE_SUB(NOW(), INTERVAL 2 MINUTE)
             ELSE DATE_SUB(NOW(), INTERVAL 6 HOUR)
           END
         ))
       )`,
    [subscriptionId],
  );
  if (!claim.affectedRows) {
    const subscription = await getSubscription(subscriptionId);
    if (
      subscription?.next_check_at &&
      new Date(subscription.next_check_at).getTime() > Date.now()
    ) {
      return deferredCheckError(subscription) || { status: paymentStatus(subscription) };
    }
    return { status: paymentStatus(subscription) };
  }

  const subscription = await getSubscription(subscriptionId);
  if (!subscription) return { status: "NOT_FOUND" };
  if (subscription.status === "active") {
    return { status: paymentStatus(subscription), subscription };
  }
  if (!BAKONG_TOKEN || !BAKONG_ACCOUNT) {
    await deferNextCheck(subscription.id, 60 * 60 * 1000, "BAKONG_NOT_CONFIGURED");
    return {
      status: "ERROR",
      code: "BAKONG_NOT_CONFIGURED",
      retryable: false,
      ...CHECK_ERRORS.BAKONG_NOT_CONFIGURED,
    };
  }

  let response;
  try {
    response = await axios.post(
      `${BAKONG_API_URL}/v1/check_transaction_by_md5`,
      { md5: subscription.bakong_md5 },
      {
        headers: { Authorization: `Bearer ${BAKONG_TOKEN}` },
        timeout: 15000,
      },
    );
  } catch (error) {
    const providerStatus = error?.response?.status;
    console.error("Bakong transaction check failed", {
      subscriptionId,
      status: providerStatus || null,
      code: error.code || null,
    });
    if (providerStatus === 401 || providerStatus === 403) {
      await deferNextCheck(subscriptionId, 60 * 60 * 1000, "BAKONG_TOKEN_REJECTED");
      return {
        status: "ERROR",
        code: "BAKONG_TOKEN_REJECTED",
        ...CHECK_ERRORS.BAKONG_TOKEN_REJECTED,
      };
    }
    if (providerStatus === 404) {
      await deferNextCheck(subscriptionId, 60 * 60 * 1000, "BAKONG_API_URL_INVALID");
      return {
        status: "ERROR",
        code: "BAKONG_API_URL_INVALID",
        ...CHECK_ERRORS.BAKONG_API_URL_INVALID,
      };
    }
    if (providerStatus === 429) {
      const retryAt = await deferNextCheck(
        subscriptionId,
        24 * 60 * 60 * 1000,
        "BAKONG_DAILY_LIMIT_EXCEEDED",
      );
      return {
        status: "ERROR",
        code: "BAKONG_DAILY_LIMIT_EXCEEDED",
        retryAt,
        ...CHECK_ERRORS.BAKONG_DAILY_LIMIT_EXCEEDED,
      };
    }
    await deferNextCheck(subscriptionId, 2 * 60 * 1000, "BAKONG_PAYMENT_UNAVAILABLE");
    return {
      status: "ERROR",
      code: "BAKONG_PAYMENT_UNAVAILABLE",
      ...CHECK_ERRORS.BAKONG_PAYMENT_UNAVAILABLE,
    };
  }

  const providerResponse = response.data;
  const responseMessage = String(providerResponse?.responseMessage || "");
  if (/daily request limit\b.*\bexceeded/i.test(responseMessage)) {
    const retryAt = await deferNextCheck(
      subscription.id,
      24 * 60 * 60 * 1000,
      "BAKONG_DAILY_LIMIT_EXCEEDED",
    );
    return {
      status: "ERROR",
      code: "BAKONG_DAILY_LIMIT_EXCEEDED",
      retryAt,
      ...CHECK_ERRORS.BAKONG_DAILY_LIMIT_EXCEEDED,
    };
  }

  const paid =
    (providerResponse?.responseCode === 0 || providerResponse?.responseCode === "0") &&
    providerResponse?.data;
  if (
    providerResponse?.errorCode === 6 ||
    /unauthori[sz]ed|invalid.{0,20}(token|credential)|token.{0,20}(invalid|expired|unauthori[sz]ed)/i.test(responseMessage)
  ) {
    await deferNextCheck(subscription.id, 60 * 60 * 1000, "BAKONG_TOKEN_REJECTED");
    console.error("Bakong rejected the API token", {
      subscriptionId: subscription.id,
      responseCode: providerResponse?.responseCode ?? null,
      errorCode: providerResponse?.errorCode ?? null,
    });
    return {
      status: "ERROR",
      code: "BAKONG_TOKEN_REJECTED",
      ...CHECK_ERRORS.BAKONG_TOKEN_REJECTED,
    };
  }

  if (paid) {
    const verification = verifyBakongTransaction(
      providerResponse.data,
      subscription,
      BAKONG_ACCOUNT,
    );
    if (!verification.valid) {
      await db.query(
        `UPDATE subscriptions
         SET status = 'review', payment_status = 'review', last_checked_at = NOW(),
             next_check_at = DATE_ADD(NOW(), INTERVAL 6 HOUR),
             last_check_error = ?
         WHERE id = ? AND status IN ('pending', 'expired', 'cancelled', 'review') AND expires_at IS NULL`,
        [verification.reason, subscription.id],
      );
      console.warn("Bakong transaction did not match subscription; manual review required", {
        subscriptionId: subscription.id,
        reason: verification.reason,
      });
      const updated = await getSubscription(subscription.id);
      return { status: paymentStatus(updated), subscription: updated };
    }

    const activated = await activateSubscription(subscription.id, verification.transactionHash);
    return { status: paymentStatus(activated), subscription: activated };
  }

  const notFound =
    providerResponse?.errorCode === 1 ||
    /not found|cannot find|could not find|no transaction/i.test(responseMessage);
  if (notFound) {
    const createdAt = new Date(subscription.created_at).getTime();
    if (
      subscription.status === "pending" &&
      Number.isFinite(createdAt) &&
      Date.now() - createdAt >= PAYMENT_TTL_MS
    ) {
      await db.query(
        "UPDATE subscriptions SET status = 'expired', payment_status = 'failed' WHERE id = ? AND status = 'pending'",
        [subscription.id],
      );
    }
    const updated = await getSubscription(subscription.id);
    return { status: paymentStatus(updated), subscription: updated };
  }

  console.error("Bakong transaction verification rejected", {
    subscriptionId: subscription.id,
    responseCode: providerResponse?.responseCode ?? null,
    errorCode: providerResponse?.errorCode ?? null,
  });
  await deferNextCheck(subscription.id, 2 * 60 * 1000, "BAKONG_PAYMENT_UNAVAILABLE");
  return {
    status: "ERROR",
    code: "BAKONG_PAYMENT_UNAVAILABLE",
    ...CHECK_ERRORS.BAKONG_PAYMENT_UNAVAILABLE,
  };
}

async function reconcilePendingPayments() {
  const [rows] = await db.query(
    `SELECT id FROM subscriptions
     WHERE status IN ('pending', 'expired', 'cancelled', 'review')
       AND expires_at IS NULL
       AND (status = 'review' OR created_at >= DATE_SUB(NOW(), INTERVAL ${MAX_RECONCILIATION_AGE_HOURS} HOUR))
       AND (next_check_at IS NULL OR next_check_at <= NOW())
       AND (
         (status = 'review' AND (
           last_checked_at IS NULL
           OR last_checked_at < DATE_SUB(NOW(), INTERVAL 1 MINUTE)
         ))
         OR (status <> 'review' AND (
           last_checked_at IS NULL
           OR last_checked_at < CASE
             WHEN created_at > DATE_SUB(NOW(), INTERVAL 5 MINUTE)
               THEN DATE_SUB(NOW(), INTERVAL 20 SECOND)
             WHEN created_at > DATE_SUB(NOW(), INTERVAL 30 MINUTE)
               THEN DATE_SUB(NOW(), INTERVAL 2 MINUTE)
             ELSE DATE_SUB(NOW(), INTERVAL 6 HOUR)
           END
         ))
       )
     ORDER BY COALESCE(last_checked_at, created_at), id
     LIMIT 30`,
  );

  for (let index = 0; index < rows.length; index += 3) {
    const batch = rows.slice(index, index + 3);
    await Promise.all(
      batch.map(async ({ id }) => {
        try {
          await reconcilePayment(id);
        } catch (error) {
          console.error("Subscription payment reconciliation failed", {
            subscriptionId: id,
            message: error.message,
          });
        }
      }),
    );
  }
}

module.exports = {
  activateSubscription,
  paymentStatus,
  reconcilePayment,
  reconcilePendingPayments,
};
