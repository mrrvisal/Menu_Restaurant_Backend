const express = require("express");
const router = express.Router();
const { auth } = require("../../common/middleware/auth");
const c = require("./subscriptions.controller");

router.get("/subscriptions/plans", c.listPlans);
router.get("/subscriptions/me", auth, c.getMine);
router.get("/subscriptions/usage", auth, c.getUsage);
router.post("/subscriptions/checkout", auth, c.checkout);
router.post("/subscriptions/cancel/:md5", auth, c.cancelCheckout);
router.get("/subscriptions/status/:md5", auth, c.checkStatus);

module.exports = router;
