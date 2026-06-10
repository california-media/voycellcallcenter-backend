const express = require("express");
const router = express.Router();
const { checkApiKey } = require("../middlewares/checkApiKey");
const { getTemplates, sendConsent, setConfig, getConfig } = require("../controllers/externalConsentController");

router.get("/templates", checkApiKey(), getTemplates);
router.post("/consent/send", checkApiKey(), sendConsent);
router.post("/config", checkApiKey(), setConfig);
router.get("/config", checkApiKey(), getConfig);

module.exports = router;
