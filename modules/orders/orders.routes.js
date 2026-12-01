const express = require("express");
const { auth, requireOwnerOrAdmin } = require("../../common/middleware/auth");
const controller = require("./orders.controller");
const { requirePlanFeature } = require("../subscriptions/planAccess.service");

const router = express.Router();
router.get("/restaurants/:id", controller.getRestaurant);
router.post("/orders", controller.create);
router.get("/orders", auth, requireOwnerOrAdmin, controller.getAll);
router.get(
  "/orders/stats",
  auth,
  requireOwnerOrAdmin,
  requirePlanFeature("analytics"),
  controller.stats,
);
router.get(
  "/orders/report",
  auth,
  requireOwnerOrAdmin,
  requirePlanFeature("analytics"),
  controller.report,
);
router.get(
  "/orders/export",
  auth,
  requireOwnerOrAdmin,
  requirePlanFeature("analytics"),
  controller.exportCsv,
);
router.get("/orders/track", controller.track);
router.patch(
  "/orders/:id/status",
  auth,
  requireOwnerOrAdmin,
  controller.updateStatus,
);
router.get(
  "/kds/orders",
  auth,
  requireOwnerOrAdmin,
  requirePlanFeature("kitchen_display"),
  controller.getAll,
);
router.get(
  "/kds/orders/:id",
  auth,
  requireOwnerOrAdmin,
  requirePlanFeature("kitchen_display"),
  controller.getOne,
);
router.patch(
  "/kds/orders/:id/status",
  auth,
  requireOwnerOrAdmin,
  requirePlanFeature("kitchen_display"),
  controller.updateStatus,
);

module.exports = router;
