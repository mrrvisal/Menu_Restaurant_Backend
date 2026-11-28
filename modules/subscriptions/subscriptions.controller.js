const { BakongKHQR, IndividualInfo, khqrData } = require("bakong-khqr");
const axios = require("axios");
const QRCode = require("qrcode");
const crypto = require("crypto");
const db = require("../../config/db");

const PAYMENT_TTL_MS = 3 * 60 * 1000;

const PLANS = [
  { id: "free", name: "Free", price: 0, currency: "USD", periodDays: 0, features: ["1 restaurant", "Basic menu", "QR codes"] },
  { id: "basic", name: "Basic", price: 0.01, currency: "USD", periodDays: 30, features: ["Up to 3 restaurants", "All menu features", "Order tracking", "Priority support"] },
  { id: "pro", name: "Pro", price: 0.02, currency: "USD", periodDays: 30, features: ["Unlimited restaurants", "Advanced analytics", "Custom branding", "Dedicated support"] },
];

function getPlan(id) {
  return PLANS.find((plan) => plan.id === id);
}

const BAKONG_API_URL = (process.env.BAKONG_API_URL || "https://api-bakong.nbc.gov.kh").replace(/\/+$/, "");
const BAKONG_TOKEN = process.env.BAKONG_TOKEN || "";
const BAKONG_ACCOUNT = process.env.BAKONG_ACCOUNT_ID || "";
const BAKONG_MERCHANT_NAME = process.env.BAKONG_MERCHANT_NAME || "Digital Menu";
const BAKONG_MERCHANT_CITY = process.env.BAKONG_MERCHANT_CITY || "Phnom Penh";

exports.listPlans = async (req, res) => {
  res.json(PLANS);
};

exports.getMine = async (req, res) => {
  try {
    await db.query(
      `UPDATE subscriptions
       SET status = 'expired'
       WHERE user_id = ? AND (
         (status = 'active' AND expires_at IS NOT NULL AND expires_at <= NOW())
         OR (status = 'pending' AND created_at <= DATE_SUB(NOW(), INTERVAL 5 MINUTE))
       )`,
      [req.user.id],
    );
    const [rows] = await db.query(
      `SELECT * FROM subscriptions
       WHERE user_id = ?
       ORDER BY
         CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
         CASE WHEN status = 'active' AND plan_id <> 'free' THEN 0 ELSE 1 END,
         id DESC
       LIMIT 1`,
      [req.user.id],
    );
    res.json({ subscription: rows[0] || null, plans: PLANS });
  } catch (err) {
    console.error("getMine error:", err.message);
    res.status(500).json({ error: "Could not load subscription details" });
  }
};

exports.checkout = async (req, res) => {
  try {
    const { planId } = req.body || {};
    const plan = getPlan(planId);
    if (!plan) return res.status(400).json({ error: "Invalid plan" });

    const [activePaidRows] = await db.query(
      `SELECT * FROM subscriptions
       WHERE user_id = ? AND status = 'active' AND plan_id <> 'free'
         AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY id DESC
       LIMIT 1`,
      [req.user.id],
    );
    const activePaidSubscription = activePaidRows[0];

    if (plan.price <= 0) {
      if (activePaidSubscription) {
        return res.status(409).json({
          error: {
            en: "Your paid plan is still active. You can choose the Free plan after it expires.",
            km: "គម្រោងបង់ប្រាក់របស់អ្នកនៅមានសុពលភាព។ អ្នកអាចជ្រើសរើសគម្រោងឥតគិតថ្លៃ បន្ទាប់ពីវាផុតកំណត់។",
          },
        });
      }

      const now = new Date();
      const expires = plan.periodDays ? new Date(now.getTime() + plan.periodDays * 86400000) : null;
      await db.query(
        "INSERT INTO subscriptions (user_id, plan_id, status, amount, currency, starts_at, expires_at) VALUES (?,?,?,?,?,?,?)",
        [req.user.id, plan.id, "active", 0, plan.currency, now, expires],
      );
      return res.json({ status: "active", plan });
    }

    if (activePaidSubscription?.plan_id === plan.id) {
      return res.json({ status: "active", plan, subscription: activePaidSubscription });
    }

    if (!BAKONG_ACCOUNT || !BAKONG_TOKEN) {
      return res.status(503).json({ error: "Bakong payments are not configured on the server" });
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
      return res.status(502).json({ error: "Bakong could not create a payment QR. Please try again." });
    }

    const qr = result?.data?.qr || result?.qr;
    if (typeof qr !== "string" || !qr) {
      console.error("Bakong KHQR generation returned no QR data");
      return res.status(502).json({ error: "Bakong returned an invalid payment QR. Please try again." });
    }

    const md5Hash =
      result?.data?.md5 ||
      result?.md5 ||
      crypto.createHash("md5").update(qr).digest("hex");
    const qrImage = await QRCode.toDataURL(qr, {
      width: 280,
      margin: 2,
      errorCorrectionLevel: "M",
    });
    const [ins] = await db.query(
      "INSERT INTO subscriptions (user_id, plan_id, status, amount, currency, bakong_md5) VALUES (?,?,?,?,?,?)",
      [req.user.id, plan.id, "pending", plan.price, plan.currency, md5Hash],
    );

    res.json({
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
  }
};

exports.cancelCheckout = async (req, res) => {
  try {
    const hash = req.params.md5;
    if (!/^[a-f0-9]{32}$/i.test(hash)) {
      return res.status(400).json({ error: "Invalid payment reference" });
    }

    await db.query(
      `UPDATE subscriptions
       SET status = 'cancelled'
       WHERE bakong_md5 = ? AND user_id = ? AND status = 'pending'`,
      [hash, req.user.id],
    );
    const [rows] = await db.query(
      "SELECT * FROM subscriptions WHERE bakong_md5 = ? AND user_id = ? LIMIT 1",
      [hash, req.user.id],
    );
    const subscription = rows[0];
    if (!subscription) return res.status(404).json({ error: "Payment not found" });

    if (subscription.status === "active") {
      return res.json({ status: "PAID", subscription });
    }
    if (subscription.status === "expired") {
      return res.json({ status: "EXPIRED", subscription });
    }
    if (subscription.status === "cancelled") {
      return res.json({ status: "CANCELLED", subscription });
    }
    return res.status(409).json({ error: "This payment could not be cancelled" });
  } catch (err) {
    console.error("cancelCheckout error:", err);
    res.status(500).json({ error: "Could not cancel the payment" });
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
    if (sub.status === "active") return res.json({ status: "PAID", subscription: sub });
    const expiredPlan = sub.status === "expired" && sub.expires_at;
    if (expiredPlan) return res.json({ status: "EXPIRED", subscription: sub });
    if (sub.status === "cancelled") return res.json({ status: "CANCELLED", subscription: sub });
    const expiredPayment = sub.status === "expired" && !sub.expires_at;
    if (sub.status !== "pending" && !expiredPayment) {
      return res.status(409).json({ error: "This payment is not pending" });
    }
    if (!BAKONG_TOKEN) {
      return res.status(503).json({ error: "Bakong payment verification is not configured" });
    }

    let response;
    try {
      response = await axios.post(
        `${BAKONG_API_URL}/v1/check_transaction_by_md5`,
        { md5: hash },
        {
          headers: { Authorization: `Bearer ${BAKONG_TOKEN}` },
          timeout: 15000,
        },
      );
    } catch (err) {
      const providerStatus = err?.response?.status;
      console.error("Bakong check error:", {
        status: providerStatus || null,
        response: err?.response?.data || null,
        message: err.message,
      });
      if (providerStatus === 401 || providerStatus === 403) {
        return res.status(503).json({
          code: "BAKONG_TOKEN_REJECTED",
          retryable: false,
          error: "Bakong rejected the API token. Check BAKONG_TOKEN and restart the backend.",
        });
      }
      if (providerStatus === 404) {
        return res.status(503).json({
          code: "BAKONG_API_URL_INVALID",
          retryable: false,
          error: "Bakong API endpoint was not found. Check BAKONG_API_URL and restart the backend.",
        });
      }
      return res.status(503).json({
        code: "BAKONG_PAYMENT_UNAVAILABLE",
        retryable: true,
        error: "Bakong could not verify this payment yet. Please retry.",
      });
    }

    const data = response.data;
    const responseCode = data?.responseCode;
    const responseMessage = String(data?.responseMessage || "");
    if (/daily request limit\b.*\bexceeded/i.test(responseMessage)) {
      return res.status(429).json({
        code: "BAKONG_DAILY_LIMIT_EXCEEDED",
        retryable: false,
        error: "Bakong's daily verification request limit has been reached. Please try again tomorrow.",
      });
    }
    const notFound = /not found|cannot find|could not find|no transaction/i.test(responseMessage);
    const paidResponse = responseCode === 0 || responseCode === "0";
    if (
      !paidResponse &&
      /unauthori[sz]ed|invalid.{0,20}(token|credential)|token.{0,20}(invalid|expired|unauthori[sz]ed)/i.test(responseMessage)
    ) {
      console.error("Bakong rejected the API token:", {
        responseCode,
        responseMessage,
      });
      return res.status(503).json({
        code: "BAKONG_TOKEN_REJECTED",
        retryable: false,
        error: "Bakong rejected the API token. Check BAKONG_TOKEN and restart the backend.",
      });
    }
    if (!paidResponse && !notFound) {
      console.error("Bakong transaction verification rejected:", {
        responseCode,
        responseMessage,
      });
      return res.status(503).json({
        code: "BAKONG_PAYMENT_UNAVAILABLE",
        retryable: true,
        error: "Bakong could not verify this payment yet. Please retry.",
      });
    }

    if (paidResponse && !data?.data) {
      console.error("Bakong transaction verification returned no transaction data");
      return res.status(503).json({
        code: "BAKONG_PAYMENT_UNAVAILABLE",
        retryable: true,
        error: "Bakong could not verify this payment yet. Please retry.",
      });
    }

    if (paidResponse) {
      const plan = getPlan(sub.plan_id);
      if (!plan) {
        console.error("Subscription references unknown plan:", sub.plan_id);
        return res.status(500).json({ error: "Subscription plan is invalid" });
      }

      const now = new Date();
      const expires = plan.periodDays ? new Date(now.getTime() + plan.periodDays * 86400000) : null;
      await db.query(
        `UPDATE subscriptions
         SET status='active', starts_at=?, expires_at=?
         WHERE id=? AND (status='pending' OR (status='expired' AND expires_at IS NULL))`,
        [now, expires, sub.id],
      );
      const [fresh] = await db.query("SELECT * FROM subscriptions WHERE id=?", [sub.id]);
      const updatedSubscription = fresh[0];
      return res.json({
        status:
          updatedSubscription.status === "active"
            ? "PAID"
            : updatedSubscription.status === "expired"
              ? "EXPIRED"
              : "CANCELLED",
        subscription: updatedSubscription,
      });
    }

    const createdAt = new Date(sub.created_at).getTime();
    if (Number.isFinite(createdAt) && Date.now() - createdAt >= PAYMENT_TTL_MS) {
      await db.query(
        "UPDATE subscriptions SET status='expired' WHERE id=? AND status='pending'",
        [sub.id],
      );
      return res.json({ status: "EXPIRED", subscription: { ...sub, status: "expired" } });
    }

    return res.json({ status: "UNPAID", subscription: sub });
  } catch (err) {
    console.error("checkStatus error:", err);
    res.status(500).json({ error: "Could not check payment status" });
  }
};
