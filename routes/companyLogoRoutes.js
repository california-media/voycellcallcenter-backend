const { Router } = require("express");
const multer = require("multer");
const {
  uploadCompanyLogo,
  removeCompanyLogo,
} = require("../controllers/editProfile");
const checkAccountStatus = require("../middlewares/checkAccountStatus");
const checkRole = require("../middlewares/roleCheck");

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/png", "image/jpeg"];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only PNG and JPG files are allowed."));
    }
  },
});

// Wrap multer so file-size / file-type errors return a clean 400 instead of a 500
const handleLogoUpload = (req, res, next) => {
  upload.single("companyLogo")(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Logo must be 2 MB or smaller."
        : err.message || "Invalid logo file.";
    return res.status(400).json({ status: "error", message });
  });
};

/**
 * @swagger
 * /companyLogo:
 *   put:
 *     summary: Upload or replace the company logo (companyAdmin only)
 *     tags: [User]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               companyLogo:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: Company logo updated
 *   delete:
 *     summary: Remove the company logo (companyAdmin only)
 *     tags: [User]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Company logo removed
 */
router.put(
  "/",
  checkAccountStatus,
  checkRole(["companyAdmin"]),
  handleLogoUpload,
  uploadCompanyLogo
);

router.delete(
  "/",
  checkAccountStatus,
  checkRole(["companyAdmin"]),
  removeCompanyLogo
);

module.exports = router;
