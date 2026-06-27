const express = require("express");
const multer  = require("multer");
const router  = express.Router();
const {
  generateContent,
  transcribeAndSummarize,
  analyzeCallHandler,
  getCallAnalysisHandler,
  setCallTranscriptionOverrideHandler,
} = require("../controllers/aiController");
const checkAccountStatus = require("../middlewares/checkAccountStatus");

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

router.post("/generate-content",         generateContent);
router.post("/transcribe-and-summarize", upload.single("audio"), transcribeAndSummarize);

router.post("/analyze-call/:callHistoryId",    checkAccountStatus, analyzeCallHandler);
router.get("/analyze-call/:callHistoryId",     checkAccountStatus, getCallAnalysisHandler);
router.post("/call-transcription-override",    checkAccountStatus, setCallTranscriptionOverrideHandler);

module.exports = router;
