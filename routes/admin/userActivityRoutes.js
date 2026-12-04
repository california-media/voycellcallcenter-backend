const express = require("express");
const router = express.Router();
const { getUserActivity, getUserActivityStats, getSessionPath, getDistinctUsers } = require("../../controllers/admin/userActivityController");

router.get("/users", getDistinctUsers);
router.get("/stats", getUserActivityStats);
router.get("/session/:sessionId", getSessionPath);
router.get("/", getUserActivity);

module.exports = router;
