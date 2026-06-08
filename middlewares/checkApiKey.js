const { validateToken } = require("../services/authentication");
const User = require("../models/userModel");

const checkApiKey = () => async (req, res, next) => {
  const key = req.headers["x-api-key"];
  if (!key) {
    return res.status(401).json({ success: false, message: "x-api-key header required" });
  }
  try {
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
