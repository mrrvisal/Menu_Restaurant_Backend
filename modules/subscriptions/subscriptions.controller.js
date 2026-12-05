const { BakongKHQR, IndividualInfo, khqrData } = require("bakong-khqr");
const QRCode = require("qrcode");
const crypto = require("crypto");
const db = require("../../config/db");
const { paymentStatus, reconcilePayment } = require("./subscriptionPayment.service");
const { PLANS, getPlan } = require("./subscriptions.plans");
const {
  ensureFreeSubscription,
  getEffectivePlan,
  getUsage,
} = require("./planAccess.service");

const PAYMENT_TTL_MS = 3 * 60 * 1000;

const BAKONG_TOKEN = process.env.BAKONG_TOKEN || "";
const BAKONG_ACCOUNT = process.env.BAKONG_ACCOUNT_ID || "";
const BAKONG_MERCHANT_NAME = process.env.BAKONG_MERCHANT_NAME || "Digital Menu";
const BAKONG_MERCHANT_CITY = process.env.BAKONG_MERCHANT_CITY || "Phnom Penh";

exports.listPlans = async (req, res) => {
  res.json(PLANS);
};

exports.getMine = async (req, res) => {
  try {
    await ensureFreeSubscription(req.user.id);
    await db.query(
      `UPDATE subscriptions
       SET status = 'expired',
           payment_status = CASE
             WHEN payment_status IN ('paid', 'not_required') THEN payment_status
             ELSE 'failed'
           END
       WHERE user_id = ? AND (
         (status = 'active' AND expires_at IS NOT NULL AND expires_at <= NOW())
         OR (status = 'scheduled' AND expires_at IS NOT NULL AND expires_at <= NOW())
         OR (status = 'pending' AND created_at <= DATE_SUB(NOW(), INTERVAL 3 MINUTE))
       )`,
      [req.user.id],
    );
    await db.query(
      `UPDATE subscriptions
       SET status = 'active'
       WHERE user_id = ? AND status = 'scheduled'
         AND starts_at IS NOT NULL AND starts_at <= NOW()
         AND (expires_at IS NULL OR expires_at > NOW())`,
      [req.user.id],
    );
    const [subscriptionRows] = await db.query(
      `SELECT s.*, s.payment_status AS paymentStatus FROM subscriptions s
       WHERE s.user_id = ? AND s.status = 'active'
         AND (s.starts_at IS NULL OR s.starts_at <= NOW())
         AND (s.expires_at IS NULL OR s.expires_at > NOW())
       ORDER BY CASE WHEN s.plan_id <> 'free' THEN 0 ELSE 1 END, s.id DESC
       LIMIT 1`,
      [req.user.id],
    );
    const [upcomingRows] = await db.query(
      `SELECT s.*, s.payment_status AS paymentStatus FROM subscriptions s
       WHERE s.user_id = ? AND s.status = 'scheduled'
         AND s.starts_at > NOW() AND s.expires_at > NOW()
       ORDER BY s.starts_at ASC, s.id ASC
       LIMIT 1`,
      [req.user.id],
    );
    const [paymentRows] = await db.query(
      `SELECT s.*, s.payment_status AS paymentStatus FROM subscriptions s
       WHERE user_id = ? AND (
         status = 'review'
         OR (status IN ('pending', 'expired') AND expires_at IS NULL
             AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR))
       )
       ORDER BY CASE status WHEN 'review' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, s.id DESC
       LIMIT 1`,
      [req.user.id],
    );
    const [cancelledPaymentRows] = await db.query(
      `SELECT s.*, s.payment_status AS paymentStatus FROM subscriptions s
       WHERE s.user_id = ? AND s.status = 'cancelled'
         AND s.expires_at IS NULL
         AND s.created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)
       ORDER BY s.id DESC
       LIMIT 1`,
      [req.user.id],
    );
    const [expiredSubscriptionRows] = await db.query(
      `SELECT s.*, s.payment_status AS paymentStatus FROM subscriptions s
       WHERE s.user_id = ? AND s.plan_id <> 'free'
         AND s.status = 'expired' AND s.payment_status = 'paid'
         AND s.expires_at IS NOT NULL
       ORDER BY s.expires_at DESC, s.id DESC
       LIMIT 1`,
      [req.user.id],
    );
    const { plan } = await getEffectivePlan(req.user.id);
    const usage = await getUsage(req.user.id);
    res.json({
      subscription: subscriptionRows[0] || null,
      upcomingSubscription: upcomingRows[0] || null,
      pendingPayment: paymentRows[0] || null,
      cancelledPayment: cancelledPaymentRows[0] || null,
      expiredSubscription: expiredSubscriptionRows[0] || null,
      plan: { id: plan.id, name: plan.name, capabilities: plan.capabilities, limits: plan.limits },
      capabilities: plan.capabilities,
      usage,
      plans: PLANS,
    });
  } catch (err) {
    console.error("getMine error:", err.message);
    res.status(500).json({ error: "Could not load subscription details" });
  }
};

exports.getUsage = async (req, res) => {
  try {
    const [{ plan, subscription }, usage] = await Promise.all([
      getEffectivePlan(req.user.id),
      getUsage(req.user.id),
    ]);
    res.json({
      plan: { id: plan.id, name: plan.name },
      subscription,
      capabilities: plan.capabilities,
      usage,
    });
  } catch (err) {
    console.error("getUsage error:", err.message);
    res.status(500).json({ error: "Could not load subscription usage" });
  }
};

exports.checkout = async (req, res) => {
  let connection;
  let transactionStarted = false;
  try {
    const { planId } = req.body || {};
    const plan = getPlan(planId);
    if (!plan) return res.status(400).json({ error: "Invalid plan" });

    if (plan.price > 0 && (!BAKONG_ACCOUNT || !BAKONG_TOKEN)) {
      return res.status(503).json({ error: "Bakong payments are not configured on the server" });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;
    const [users] = await connection.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [req.user.id]);
    if (!users.length) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "User not found" });
    }

    await connection.query(
      `UPDATE subscriptions SET status = 'expired', payment_status = 'failed'
       WHERE user_id = ? AND status = 'pending'
         AND created_at <= DATE_SUB(NOW(), INTERVAL 3 MINUTE)`,
      [req.user.id],
    );
    const [activePaidRows] = await connection.query(
      `SELECT * FROM subscriptions
       WHERE user_id = ? AND status = 'active' AND plan_id <> 'free'
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY id DESC LIMIT 1`,
      [req.user.id],
    );
    const activePaidSubscription = activePaidRows[0];

    if (plan.price > 0 && activePaidSubscription?.plan_id === plan.id) {
      await connection.commit();
      transactionStarted = false;
      return res.json({ status: "active", plan, subscription: activePaidSubscription });
    }

    const [scheduledRows] = await connection.query(
      `SELECT id, plan_id, starts_at, expires_at FROM subscriptions
       WHERE user_id = ? AND status = 'scheduled' AND expires_at > NOW()
       ORDER BY starts_at ASC, id ASC LIMIT 1 FOR UPDATE`,
      [req.user.id],
    );
    if (scheduledRows.length) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        code: "PLAN_CHANGE_SCHEDULED",
        error: {
          en: "A paid plan change is already scheduled. You can choose another plan after it takes effect.",
          km: "មានការផ្លាស់ប្តូរគម្រោងបង់ប្រាក់ដែលបានកំណត់ពេលរួចហើយ។ អ្នកអាចជ្រើសរើសគម្រោងថ្មី បន្ទាប់ពីវាចាប់ផ្តើម។",
        },
      });
    }

    const [reviewRows] = await connection.query(
      `SELECT id FROM subscriptions
       WHERE user_id = ? AND status = 'review'
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [req.user.id],
    );
    if (reviewRows.length) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        code: "PAYMENT_REVIEW",
        error: {
          en: "A previous payment needs manual review. Please contact support before starting another payment.",
          km: "ការទូទាត់មុនត្រូវការការត្រួតពិនិត្យដោយបុគ្គលិក។ សូមទាក់ទងជំនួយ មុនពេលចាប់ផ្តើមការទូទាត់ថ្មី។",
        },
      });
    }

    const [pendingRows] = await connection.query(
      `SELECT id FROM subscriptions
       WHERE user_id = ? AND (
         status = 'pending'
         OR (status = 'cancelled' AND created_at > DATE_SUB(NOW(), INTERVAL 3 MINUTE))
       )
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [req.user.id],
    );
    if (pendingRows.length) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(409).json({
        code: "PAYMENT_PENDING",
        error: "A subscription payment is already pending for this account",
      });
    }

    if (plan.price <= 0) {
      if (activePaidSubscription) {
        await connection.rollback();
        transactionStarted = false;
        return res.status(409).json({
          error: {
            en: "Your paid plan is still active. You can choose the Free plan after it expires.",
            km: "គម្រោងបង់ប្រាក់របស់អ្នកនៅមានសុពលភាព។ អ្នកអាចជ្រើសរើសគម្រោងឥតគិតថ្លៃ បន្ទាប់ពីវាផុតកំណត់។",
          },
        });
      }

      const [freeRows] = await connection.query(
        `SELECT id FROM subscriptions
         WHERE user_id = ? AND plan_id = 'free' AND status = 'active'
         LIMIT 1 FOR UPDATE`,
        [req.user.id],
      );
      if (!freeRows.length) {
        await connection.query(
          `INSERT INTO subscriptions
           (user_id, plan_id, status, payment_status, amount, currency, starts_at, expires_at)
           VALUES (?, 'free', 'active', 'not_required', 0, ?, NOW(), NULL)`,
          [req.user.id, plan.currency],
        );
      }
      await connection.commit();
      transactionStarted = false;
      return res.json({ status: "active", plan });
    }

    const expiresAt = new Date(Date.now() + PAYMENT_TTL_MS);
    const khqr = new BakongKHQR();
    const info = new IndividualInfo(
      BAKONG_ACCOUNT,
      BAKONG_MERCHANT_NAME,
      BAKONG_MERCHANT_CITY,
      {
        currency: khqrData.currency.usd,
        amount: plan.price,
        expirationTimestamp: expiresAt.getTime(),
      },
    );
    const result = khqr.generateIndividual(info);
    const statusCode = result?.status?.code;
    if (statusCode !== undefined && String(statusCode) !== "0") {
      console.error("Bakong KHQR generation failed:", result.status);
      await connection.rollback();
      transactionStarted = false;
      return res.status(502).json({ error: "Bakong could not create a payment QR. Please try again." });
    }

    const qr = result?.data?.qr || result?.qr;
    if (typeof qr !== "string" || !qr) {
      console.error("Bakong KHQR generation returned no QR data");
      await connection.rollback();
      transactionStarted = false;
      return res.status(502).json({ error: "Bakong returned an invalid payment QR. Please try again." });
    }

    const md5Hash = String(
      result?.data?.md5 || result?.md5 || crypto.createHash("md5").update(qr).digest("hex"),
    ).toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(md5Hash)) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(502).json({ error: "Bakong returned an invalid payment reference. Please try again." });
    }
    const qrImage = await QRCode.toDataURL(qr, {
      width: 280,
      margin: 2,
      errorCorrectionLevel: "M",
    });
    const [ins] = await connection.query(
      `INSERT INTO subscriptions
       (user_id, plan_id, status, payment_status, amount, currency, bakong_md5, qr_expires_at)
       VALUES (?,?, 'pending', 'pending', ?,?,?,?)`,
      [req.user.id, plan.id, plan.price, plan.currency, md5Hash, expiresAt],
    );
    await connection.commit();
    transactionStarted = false;

    return res.json({
      subscriptionId: ins.insertId,
      plan,
      amount: plan.price,
      currency: plan.currency,
      merchantName: BAKONG_MERCHANT_NAME,
      qr,
      qrImage,
      md5: md5Hash,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (err) {
    console.error("checkout error:", err);
    res.status(500).json({ error: "Could not start the subscription checkout" });
  } finally {
    if (transactionStarted && connection) await connection.rollback();
    if (connection) connection.release();
  }
};

exports.cancelCheckout = async (req, res) => {
  let connection;
  let transactionStarted = false;
  try {
    const hash = req.params.md5;
    if (!/^[a-f0-9]{32}$/i.test(hash)) {
      return res.status(400).json({ error: "Invalid payment reference" });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();
    transactionStarted = true;
    const [ownerRows] = await connection.query(
      "SELECT id, user_id FROM subscriptions WHERE bakong_md5 = ? AND user_id = ? LIMIT 1",
      [hash, req.user.id],
    );
    const owner = ownerRows[0];
    if (!owner) {
      await connection.rollback();
      transactionStarted = false;
      return res.status(404).json({ error: "Payment not found" });
    }
    await connection.query("SELECT id FROM users WHERE id = ? FOR UPDATE", [owner.user_id]);
    const [rows] = await connection.query(
      "SELECT * FROM subscriptions WHERE id = ? FOR UPDATE",
      [owner.id],
    );
    const subscription = rows[0];
    if (!subscription) return res.status(404).json({ error: "Payment not found" });

    if (subscription.status === "active" || subscription.status === "scheduled") {
      await connection.commit();
      transactionStarted = false;
      return res.json({ status: "PAID", subscription });
    }
    if (subscription.status === "expired") {
      await connection.commit();
      transactionStarted = false;
      return res.json({ status: "EXPIRED", subscription });
    }
    if (subscription.status === "cancelled") {
      await connection.commit();
      transactionStarted = false;
      return res.json({ status: "CANCELLED", subscription });
    }
    if (subscription.status === "pending") {
      await connection.query(
        `UPDATE subscriptions SET status = 'cancelled', payment_status = 'failed'
         WHERE id = ? AND status = 'pending'`,
        [subscription.id],
      );
      await connection.commit();
      transactionStarted = false;
      return res.json({
        status: "CANCELLED",
        paymentStillPossibleUntil: subscription.qr_expires_at,
      });
    }
    await connection.commit();
    transactionStarted = false;
    return res.status(409).json({ error: "This payment could not be cancelled" });
  } catch (err) {
    console.error("cancelCheckout error:", err);
    res.status(500).json({ error: "Could not cancel the payment" });
  } finally {
    if (transactionStarted && connection) await connection.rollback();
    if (connection) connection.release();
  }
};

exports.checkStatus = async (req, res) => {
  try {
    const hash = req.params.md5;
    if (!/^[a-f0-9]{32}$/i.test(hash)) {
      return res.status(400).json({ error: "Invalid payment reference" });
    }

    const [rows] = await db.query(
      "SELECT * FROM subscriptions WHERE bakong_md5 = ? AND user_id = ? LIMIT 1",
      [hash, req.user.id],
    );
    const sub = rows[0];
    if (!sub) return res.status(404).json({ error: "Payment not found" });
    if (sub.status === "active" || sub.status === "scheduled") {
      return res.json({ status: "PAID", subscription: sub });
    }
    const expiredPlan = sub.status === "expired" && sub.expires_at;
    if (expiredPlan) return res.json({ status: "EXPIRED", subscription: sub });
    const eligiblePayment = ["pending", "expired", "cancelled", "review"].includes(sub.status) && !sub.expires_at;
    if (!eligiblePayment) {
      return res.status(409).json({ error: "This payment is not pending" });
    }
    const result = await reconcilePayment(sub.id);
    if (result.status === "ERROR") {
      const status = result.code === "BAKONG_DAILY_LIMIT_EXCEEDED" ? 429 : 503;
      return res.status(status).json({
        code: result.code,
        retryable: result.retryable,
        retryAt: result.retryAt || null,
        error: result.error,
      });
    }
    const [freshRows] = await db.query("SELECT * FROM subscriptions WHERE id = ?", [sub.id]);
    return res.json({
      status: result.status,
      subscription: freshRows[0] || sub,
    });
  } catch (err) {
    console.error("checkStatus error:", err);
    res.status(500).json({ error: "Could not check payment status" });
  }
};
