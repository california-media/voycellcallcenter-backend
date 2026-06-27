const express = require("express");
const router = express.Router();
const { checkForAuthentication } = require("../middlewares/authentication");
const multer = require("multer");
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024 }, // 64 MB (WhatsApp video max)
  fileFilter: (_req, file, cb) => {
    const allowed = /^(image|video|audio)\//i.test(file.mimetype) ||
      /^application\/(pdf|msword|vnd\.openxmlformats|vnd\.ms-excel|vnd\.ms-powerpoint)/.test(file.mimetype) ||
      file.mimetype === "text/plain";
    cb(null, allowed);
  },
});
const br = require("../controllers/wabaBasicReplyController");
const fl = require("../controllers/wabaFlowController");

// ── Basic Replies ──────────────────────────────────────
router.get   ("/basic-replies",          checkForAuthentication(), br.list);
router.post  ("/basic-replies",          checkForAuthentication(), br.create);
router.put   ("/basic-replies/:id",      checkForAuthentication(), br.update);
router.delete("/basic-replies/:id",      checkForAuthentication(), br.remove);
router.patch ("/basic-replies/:id/toggle", checkForAuthentication(), br.toggle);

// ── Flows ──────────────────────────────────────────────
// Static paths MUST come before /:id routes to avoid param capture
router.get   ("/flows",                  checkForAuthentication(), fl.list);
router.post  ("/flows",                  checkForAuthentication(), fl.create);
router.post  ("/flows/import",           checkForAuthentication(), fl.importFlow);
router.get   ("/csat",                   checkForAuthentication(), fl.csatAll);
router.get   ("/flows/:id",              checkForAuthentication(), fl.get);
router.put   ("/flows/:id",              checkForAuthentication(), fl.update);
router.delete("/flows/:id",              checkForAuthentication(), fl.remove);
router.patch ("/flows/:id/toggle",       checkForAuthentication(), fl.toggle);
router.get   ("/flows/:id/submissions",  checkForAuthentication(), fl.submissions);
router.post  ("/flows/:id/trigger",      checkForAuthentication(), fl.manualTrigger);
router.get   ("/flows/:id/csat",         checkForAuthentication(), fl.csatList);
router.get   ("/flows/:id/export",       checkForAuthentication(), fl.exportFlow);
router.post  ("/flows/:id/duplicate",    checkForAuthentication(), fl.duplicateFlow);

// ── Media Upload ───────────────────────────────────────
router.post  ("/upload-media", checkForAuthentication(), upload.single("file"), fl.uploadMedia);
router.delete("/upload-media", checkForAuthentication(), fl.deleteMedia);

module.exports = router;
