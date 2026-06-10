const { validateToken } = require("../services/authentication");
const User = require("../models/userModel");

const checkApiKey = () => async (req, res, next) => {
  const key = req.headers["x-api-key"];
  if (!key) {
    return res.status(401).json({ success: false, message: "x-api-key header required" });
  }

  try {
    // Try static token first (DB lookup — never expires)
    if (key.startsWith("voycell_")) {
      const user = await User.findOne({ externalApiKey: key }).select(
        "role createdByWhichCompanyAdmin whatsappWaba firstname lastname email externalApiKey"
      );
      if (user) {
        req.user = user;
        return next();
      }
      return res.status(401).json({ success: false, message: "Invalid API key" });
    }

    // Fallback: JWT dynamic token (expires in 7 days)
    const payload = validateToken(key);
    const user = await User.findById(payload._id).select(
      "role createdByWhichCompanyAdmin whatsappWaba firstname lastname email"
    );
    if (!user) {
      return res.status(401).json({ success: false, message: "User not found" });
    }
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid or expired API key" });
  }
};

module.exports = { checkApiKey };
