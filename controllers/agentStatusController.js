const service = require("../services/agentStatusService");

const fail = (res, e) => {
  console.error("[agentStatus]", e.message);
  return res.status(500).json({ status: "error", message: "Server error" });
};

const reply = (res, result) =>
  result.error
    ? res.status(result.code).json({ status: "error", message: result.error })
    : res.status(200).json({ status: "success", data: result.data, ...(result.options ? { options: result.options } : {}) });

exports.heartbeat = async (req, res) => {
  try {
    if (!["user", "companyAdmin"].includes(req.user.role)) {
      return res.status(403).json({ status: "error", message: "Access denied" });
    }
    const data = await service.recordHeartbeat({
      userId: req.user._id,
      onCall: !!req.body.onCall,
      fresh: req.body.fresh === true,
      now: new Date(),
    });
    return res.status(200).json({ status: "success", data });
  } catch (e) { return fail(res, e); }
};

exports.setMyStatus = async (req, res) => {
  try {
    return reply(res, await service.setStatus({ actor: req.user, targetUserId: req.user._id, status: req.body.status, now: new Date() }));
  } catch (e) { return fail(res, e); }
};

exports.setUserStatus = async (req, res) => {
  try {
    return reply(res, await service.setStatus({ actor: req.user, targetUserId: req.params.userId, status: req.body.status, now: new Date() }));
  } catch (e) { return fail(res, e); }
};

exports.listCompany = async (req, res) => {
  try {
    return reply(res, await service.listCompanyStatuses({ actor: req.user, companyAdminId: req.query.companyAdminId, now: new Date() }));
  } catch (e) { return fail(res, e); }
};

exports.getStatusList = async (req, res) => {
  try {
    return reply(res, await service.getCompanyStatusList({ actor: req.user }));
  } catch (e) { return fail(res, e); }
};

exports.saveStatusList = async (req, res) => {
  try {
    return reply(res, await service.saveCompanyStatusList({ actor: req.user, statuses: req.body.statuses }));
  } catch (e) { return fail(res, e); }
};

exports.report = async (req, res) => {
  try {
    return reply(res, await service.statusReport({
      actor: req.user, companyAdminId: req.query.companyAdminId,
      from: req.query.from, to: req.query.to, date: req.query.date, tz: req.query.tz, now: new Date(),
    }));
  } catch (e) { return fail(res, e); }
};
