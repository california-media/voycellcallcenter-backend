const UserSession = require("../../models/UserSession");
const User        = require("../../models/userModel");

// ── Zero-dependency user-agent parser ─────────────────────────────────────────
function parseUA(ua) {
  if (!ua) return { browser: {}, os: {}, device: { type: "desktop" } };
  const s = ua;
  let bName = null, bVer = null;
  const browsers = [
    [/edg(?:e|a|ios)?\/(\d+)/i, "Edge"],
    [/opr\/(\d+)/i,             "Opera"],
    [/samsungbrowser\/(\d+)/i,  "Samsung Browser"],
    [/ucbrowser\/(\d+)/i,       "UC Browser"],
    [/firefox\/(\d+)/i,         "Firefox"],
    [/chrome\/(\d+)/i,          "Chrome"],
    [/version\/(\d+).*safari/i, "Safari"],
    [/msie (\d+)/i,             "IE"],
    [/trident.*rv:(\d+)/i,      "IE"],
  ];
  for (const [re, name] of browsers) {
    const m = s.match(re);
    if (m) { bName = name; bVer = m[1]; break; }
  }
  let oName = null, oVer = null;
  const oses = [
    [/windows nt ([\d.]+)/i,  "Windows"],
    [/iphone os ([\d_]+)/i,   "iOS"],
    [/ipad.*os ([\d_]+)/i,    "iPadOS"],
    [/android ([\d.]+)/i,     "Android"],
    [/mac os x ([\d_.]+)/i,   "macOS"],
    [/cros/i,                 "ChromeOS"],
    [/linux/i,                "Linux"],
  ];
  for (const [re, name] of oses) {
    const m = s.match(re);
    if (m) { oName = name; oVer = (m[1] || "").replace(/_/g, "."); break; }
  }
  let dType = "desktop";
  if (/mobile/i.test(s) && !/tablet/i.test(s)) dType = "mobile";
  else if (/tablet|ipad/i.test(s))              dType = "tablet";
  return { browser: { name: bName, version: bVer }, os: { name: oName, version: oVer }, device: { type: dType, vendor: null, model: null } };
}

// ── Called by frontend on login ───────────────────────────────────────────────
const saveUserSession = async (req, res) => {
  try {
    const { screenWidth, screenHeight, viewportWidth, viewportHeight, pixelRatio, timezone, language } = req.body;

    const ua = req.headers["user-agent"] || "";
    const { browser: browserResult, os: osResult, device: deviceResult } = parseUA(ua);

    const deviceType = deviceResult.type
      ? (deviceResult.type === "mobile" ? "mobile" : deviceResult.type === "tablet" ? "tablet" : "desktop")
      : "desktop";

    const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || null;

    const user = req.user;

    await UserSession.create({
      userId:    user._id,
      userEmail: user.email || null,
      userName:  `${user.firstname || ""} ${user.lastname || ""}`.trim() || null,
      userRole:  user.role || null,
      ip,
      userAgent:      ua,
      browser:        `${browserResult.name || ""} ${browserResult.version || ""}`.trim() || null,
      browserName:    browserResult.name || null,
      browserVersion: browserResult.version || null,
      os:             `${osResult.name || ""} ${osResult.version || ""}`.trim() || null,
      osName:         osResult.name || null,
      osVersion:      osResult.version || null,
      deviceType,
      deviceVendor: deviceResult.vendor || null,
      deviceModel:  deviceResult.model  || null,
      screenWidth:    screenWidth  || null,
      screenHeight:   screenHeight || null,
      viewportWidth:  viewportWidth  || null,
      viewportHeight: viewportHeight || null,
      pixelRatio:     pixelRatio || null,
      timezone: timezone || null,
      language: language || null,
      loginAt:  new Date(),
    });

    res.json({ success: true });
  } catch (err) {
    console.error("saveUserSession error:", err);
    res.status(500).json({ success: false, message: "Failed to save session" });
  }
};

// ── Admin: get all sessions ───────────────────────────────────────────────────
const getUserSessions = async (req, res) => {
  try {
    const {
      page = 1, limit = 50,
      userId, userRole, deviceType,
      search,       // search in email/name
      startDate, endDate,
    } = req.query;

    const filter = {};
    if (userId)     filter.userId = userId;
    if (userRole)   filter.userRole = userRole;
    if (deviceType) filter.deviceType = deviceType;
    if (search)     filter.$or = [
      { userEmail: { $regex: search, $options: "i" } },
      { userName:  { $regex: search, $options: "i" } },
      { ip:        { $regex: search, $options: "i" } },
    ];
    if (startDate || endDate) {
      filter.loginAt = {};
      if (startDate) filter.loginAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.loginAt.$lte = end;
      }
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);
    const [sessions, total] = await Promise.all([
      UserSession.find(filter).sort({ loginAt: -1 }).skip(skip).limit(parseInt(limit)).lean(),
      UserSession.countDocuments(filter),
    ]);

    res.json({ success: true, sessions, total, page: parseInt(page), limit: parseInt(limit) });
  } catch (err) {
    console.error("getUserSessions error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch sessions" });
  }
};

// ── Admin: session metrics summary ───────────────────────────────────────────
const getSessionStats = async (req, res) => {
  try {
    const { userRole, deviceType, search, startDate, endDate } = req.query;

    const match = {};
    if (userRole)   match.userRole = userRole;
    if (deviceType) match.deviceType = deviceType;
    if (search)     match.$or = [
      { userEmail: { $regex: search, $options: "i" } },
      { userName:  { $regex: search, $options: "i" } },
      { ip:        { $regex: search, $options: "i" } },
    ];
    if (startDate || endDate) {
      match.loginAt = {};
      if (startDate) match.loginAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        match.loginAt.$lte = end;
      }
    }

    const hasMatch = Object.keys(match).length > 0;
    const pipeline = (groupStage, extra = []) => [
      ...(hasMatch ? [{ $match: match }] : []),
      groupStage,
      ...extra,
    ];

    const [deviceBreakdown, browserBreakdown, osBreakdown, topUsers] = await Promise.all([
      UserSession.aggregate(pipeline({ $group: { _id: "$deviceType", count: { $sum: 1 } } })),
      UserSession.aggregate(pipeline({ $group: { _id: "$browserName", count: { $sum: 1 } } }, [{ $sort: { count: -1 } }, { $limit: 8 }])),
      UserSession.aggregate(pipeline({ $group: { _id: "$osName",      count: { $sum: 1 } } }, [{ $sort: { count: -1 } }, { $limit: 8 }])),
      UserSession.aggregate(pipeline(
        { $group: { _id: "$userEmail", name: { $first: "$userName" }, count: { $sum: 1 } } },
        [{ $sort: { count: -1 } }, { $limit: 10 }]
      )),
    ]);

    res.json({ success: true, deviceBreakdown, browserBreakdown, osBreakdown, topUsers });
  } catch (err) {
    res.status(500).json({ success: false, message: "Failed to fetch stats" });
  }
};

// GET /superAdmin/user-sessions/users — distinct users who have sessions
const getDistinctUsers = async (req, res) => {
  try {
    const users = await UserSession.aggregate([
      { $match: { userId: { $exists: true, $ne: null } } },
      {
        $group: {
          _id: "$userId",
          userName:  { $max: "$userName" },
          userEmail: { $max: "$userEmail" },
          userRole:  { $max: "$userRole" },
        },
      },
      { $sort: { userName: 1 } },
    ]);
    res.json({ success: true, users });
  } catch (err) {
    res.status(500).json({ success: false, message: "Failed to fetch users" });
  }
};

module.exports = { saveUserSession, getUserSessions, getSessionStats, getDistinctUsers };
