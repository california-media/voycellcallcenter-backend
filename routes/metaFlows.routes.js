const express = require("express");
const router  = express.Router();
const { checkForAuthentication } = require("../middlewares/authentication");
const c = require("../controllers/metaFlowsController");

// Data exchange endpoint — called by Meta directly (no auth header)
router.post("/endpoint", c.dataExchangeEndpoint);

// RSA key utilities
router.post("/keys/generate",      checkForAuthentication(), c.generateKeys);
router.post("/keys/upload-public", checkForAuthentication(), c.uploadPublicKey);

// Import
router.post("/import", checkForAuthentication(), c.importFlow);

// Flow CRUD
router.post  ("/",                checkForAuthentication(), c.createFlow);
router.get   ("/",                checkForAuthentication(), c.listFlows);
router.get   ("/:id",             checkForAuthentication(), c.getFlow);
router.put   ("/:id",             checkForAuthentication(), c.updateFlow);
router.delete("/:id",             checkForAuthentication(), c.deleteFlow);

// Flow lifecycle
router.post("/:id/push",       checkForAuthentication(), c.pushToMeta);
router.post("/:id/publish",    checkForAuthentication(), c.publishFlow);
router.post("/:id/deprecate",  checkForAuthentication(), c.deprecateFlow);
router.get ("/:id/preview",    checkForAuthentication(), c.getPreview);

module.exports = router;
