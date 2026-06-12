const express = require("express");
const router = express.Router();
const { checkForAuthentication } = require("../middlewares/authentication");
const { captureField } = require("../controllers/internalCaptureFieldController");

router.post("/capture-field", checkForAuthentication(), captureField);

module.exports = router;
