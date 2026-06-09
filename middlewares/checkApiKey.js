const User = require("../models/userModel");

const checkApiKey = () => async (req, res, next) => {
  const key = req.headers["x-api-key"];
  if (!key) {
    return res.status(401).json({ success: false, message: "x-api-key header required" });
  }
  try {
    const user = await User.findOne({ externalApiKey: key }).select(
      "role createdByWhichCompanyAdmin whatsappWaba firstname lastname email externalApiKey"
    );
    if (!user) {
      return res.status(401).json({ success: false, message: "Invalid API key" });
    }
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid API key" });
  }
};

module.exports = { checkApiKey };
