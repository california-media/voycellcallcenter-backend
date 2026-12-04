const express = require("express");
const router = express.Router();
const { getUserSessions, getSessionStats, getDistinctUsers } = require("../../controllers/admin/userSessionsController");

router.get("/users", getDistinctUsers);
router.get("/stats", getSessionStats);
router.get("/", getUserSessions);

module.exports = router;
