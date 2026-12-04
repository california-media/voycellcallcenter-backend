const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/didlogicController");

router.get("/numbers/calling-numbers", ctrl.getCallingNumbers);
router.patch("/numbers/default-caller", ctrl.setDefaultCallerDID);
router.get("/numbers/countries", ctrl.getAvailableCountries);
router.get("/numbers/browse", ctrl.browseNumbers);
router.get("/numbers/kyc-requirements", ctrl.getKYCInfo);
router.post("/numbers/buy", ctrl.buyNumber);
router.get("/numbers/my", ctrl.getMyNumbers);
// One-line renewal warning in the header (every page)
router.get("/numbers/renewal-alerts", ctrl.getRenewalAlerts);
router.post("/numbers/renewal-alerts/dismiss", ctrl.dismissRenewalAlert);
router.get("/numbers/agents", ctrl.getMyAgents);
router.put("/numbers/my/:id/assign", ctrl.assignNumberToAgent);
// "Pay now" for a number stopped because its monthly renewal was not paid
router.post("/numbers/:number/renew-now", ctrl.renewNumberNow);
// Release a number at the end of its paid time (preview the popup, confirm, change your mind)
router.get("/numbers/:number/release-preview", ctrl.getReleasePreview);
router.post("/numbers/:number/release", ctrl.requestNumberRelease);
router.post("/numbers/:number/keep", ctrl.keepNumberRelease);
router.get("/call-records", ctrl.getCallRecords);
router.get("/transactions", ctrl.getDIDTransactions);

module.exports = router;
