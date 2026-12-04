const express = require("express");
const router = express.Router();
const { heartbeat, setMyStatus, setUserStatus, listCompany, getStatusList, saveStatusList, report } = require("../controllers/agentStatusController");

router.post("/heartbeat", heartbeat);
router.get("/company", listCompany);
router.put("/me", setMyStatus);
router.put("/user/:userId", setUserStatus);
router.get("/statuses", getStatusList);
router.put("/statuses", saveStatusList);
router.get("/report", report);

module.exports = router;
