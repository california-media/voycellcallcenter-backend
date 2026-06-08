const express = require("express");
const router = express.Router();
const { checkApiKey } = require("../middlewares/checkApiKey");
const { getTemplates, sendConsent } = require("../controllers/externalConsentController");

router.get("/templates", checkApiKey(), getTemplates);
router.post("/consent/send", checkApiKey(), sendConsent);

module.exports = router;
