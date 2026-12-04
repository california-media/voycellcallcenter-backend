const {
  SchedulerClient,
  CreateScheduleCommand,
  UpdateScheduleCommand,
  DeleteScheduleCommand,
} = require("@aws-sdk/client-scheduler");

const client = new SchedulerClient({
  region: "eu-north-1",
});

const createCampaignSchedule = async ({
  campaignId,
  scheduleTime,
  payload,
}) => {

  const command = new CreateScheduleCommand({
    Name: `campaign-${campaignId}`,
    GroupName: "default",
    ScheduleExpression: `at(${scheduleTime})`, // must be YYYY-MM-DDTHH:MM:SS
    FlexibleTimeWindow: { Mode: "OFF" },
    Target: {
      Arn: process.env.SCHEDULE_LAMBDA_ARN,
      RoleArn: process.env.SCHEDULER_ROLE_ARN,
      Input: JSON.stringify(payload),
    },
  });

  await client.send(command);
};

const deleteCampaignSchedule = async (campaignId) => {
  try {
    const command = new DeleteScheduleCommand({
      Name: `campaign-${campaignId}`,
      GroupName: "default",
    });

    await client.send(command);

    console.log(`✅ Schedule deleted for campaign ${campaignId}`);
  } catch (error) {
    console.error("❌ Error deleting schedule:", error.message);
  }
};



// ── Email batch schedules ─────────────────────────────────────────────────────

/**
 * Schedule one email batch.
 * Name format: email-batch-{jobId}-{batchIndex}
 * The Lambda will receive event.type === "SEND_EMAIL_BATCH"
 */
const createEmailBatchSchedule = async ({ jobId, batchIndex, scheduleTime, payload }) => {
  const minimalTarget = {
    Arn:    process.env.SCHEDULE_LAMBDA_ARN,
    RoleArn: process.env.SCHEDULER_ROLE_ARN,
    Input:  JSON.stringify({ type: "SEND_EMAIL_BATCH", ...payload }),
  };

  const baseParams = {
    Name:                 `email-batch-${jobId}-${batchIndex}`,
    GroupName:            "default",
    ScheduleExpression:   `at(${scheduleTime})`,
    FlexibleTimeWindow:   { Mode: "OFF" },
    ActionAfterCompletion: "DELETE",
  };

  console.log(`[EmailBatch] Creating schedule for batch ${batchIndex} at ${scheduleTime} | LambdaARN: ${process.env.SCHEDULE_LAMBDA_ARN ? "SET" : "NOT SET"} | RoleARN: ${process.env.SCHEDULER_ROLE_ARN ? "SET" : "NOT SET"} | DLQ: ${process.env.SCHEDULER_DLQ_ARN ? "SET" : "NOT SET"}`);

  // ── Attempt 1: with DLQ + RetryPolicy (preferred, if DLQ is configured) ──
  if (process.env.SCHEDULER_DLQ_ARN) {
    try {
      await client.send(new CreateScheduleCommand({
        ...baseParams,
        Target: {
          ...minimalTarget,
          RetryPolicy:       { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 3600 },
          DeadLetterConfig:  { Arn: process.env.SCHEDULER_DLQ_ARN },
        },
      }));
      console.log(`[EmailBatch] ✅ Schedule created with DLQ for batch ${batchIndex}`);
      return;
    } catch (dlqErr) {
      console.warn(`[EmailBatch] ⚠️  DLQ attempt failed for batch ${batchIndex}: [${dlqErr.name}] ${dlqErr.message} — falling back to minimal schedule`);
    }
  }

  // ── Attempt 2: minimal fallback — EXACTLY the same as the original working code ──
  // No RetryPolicy, no DLQ. This is what was working before the DLQ was added.
  try {
    await client.send(new CreateScheduleCommand({
      ...baseParams,
      Target: minimalTarget,
    }));
    console.log(`[EmailBatch] ✅ Schedule created (minimal) for batch ${batchIndex}`);
  } catch (fallbackErr) {
    console.error(`[EmailBatch] ❌ Minimal fallback ALSO failed for batch ${batchIndex}: [${fallbackErr.name}] ${fallbackErr.message}`);
    console.error(`[EmailBatch]    scheduleTime: ${scheduleTime}`);
    console.error(`[EmailBatch]    SCHEDULE_LAMBDA_ARN: ${process.env.SCHEDULE_LAMBDA_ARN}`);
    console.error(`[EmailBatch]    SCHEDULER_ROLE_ARN:  ${process.env.SCHEDULER_ROLE_ARN}`);
    throw fallbackErr; // re-throw so the controller marks this batch as failed
  }
};

const deleteEmailBatchSchedule = async (jobId, batchIndex) => {
  try {
    const command = new DeleteScheduleCommand({
      Name:      `email-batch-${jobId}-${batchIndex}`,
      GroupName: "default",
    });
    await client.send(command);
  } catch (err) {
    console.error(`[EmailBatch] Error deleting schedule ${jobId}-${batchIndex}:`, err.message);
  }
};

/**
 * Creates (or updates if already exists) a recurring hourly EventBridge schedule
 * that fires WABA_SESSION_TIMEOUT to time out stale flow sessions.
 * Call once at server startup on AWS.
 */
const ensureWabaSessionTimeoutSchedule = async () => {
  const scheduleParams = {
    Name: "waba-session-timeout-5min",
    GroupName: "default",
    ScheduleExpression: "rate(5 minutes)",
    FlexibleTimeWindow: { Mode: "OFF" },
    Target: {
      Arn: process.env.SCHEDULE_LAMBDA_ARN,
      RoleArn: process.env.SCHEDULER_ROLE_ARN,
      Input: JSON.stringify({ type: "WABA_SESSION_TIMEOUT" }),
    },
  };

  try {
    await client.send(new CreateScheduleCommand(scheduleParams));
    console.log("[EventBridge] WABA session timeout schedule created (every 5 min)");
  } catch (err) {
    if (err.name === "ConflictException") {
      // Schedule already exists — update it to ensure target is current
      await client.send(new UpdateScheduleCommand(scheduleParams));
      console.log("[EventBridge] WABA session timeout schedule updated (every 5 min)");
    } else {
      console.error("[EventBridge] Failed to create WABA session timeout schedule:", err.message);
    }
  }
};

// ── Phone-number renewal: one-time schedule per number ───────────────────────
// No polling. Each renewal record gets ONE "at()" schedule for the next moment it needs
// attention (5-day warning, the charge, a stopped-number retry, or release after grace).
// When it fires, the Lambda handles that company and books the next one.
const numberRenewalScheduleName = (recordId) => `nr-${recordId}`;

// Time the schedule is booked for: at() must be in the future (at least 2 min ahead), and it
// takes whole seconds only, so round UP — cutting the milliseconds would fire it before `at`,
// when the run finds nothing due yet.
const numberRenewalScheduleTime = (at, nowMs = Date.now()) =>
  new Date(Math.ceil(Math.max(new Date(at).getTime(), nowMs + 2 * 60 * 1000) / 1000) * 1000);

const setNumberRenewalSchedule = async ({ recordId, companyAdminId, at }) => {
  const when = numberRenewalScheduleTime(at);
  const params = {
    Name: numberRenewalScheduleName(recordId),
    GroupName: "default",
    ScheduleExpression: `at(${when.toISOString().slice(0, 19)})`,
    ScheduleExpressionTimezone: "UTC",
    FlexibleTimeWindow: { Mode: "OFF" },
    ActionAfterCompletion: "DELETE",
    Target: {
      Arn: process.env.SCHEDULE_LAMBDA_ARN,
      RoleArn: process.env.SCHEDULER_ROLE_ARN,
      Input: JSON.stringify({ type: "NUMBER_RENEWAL", companyAdminId: String(companyAdminId) }),
    },
  };
  try {
    await client.send(new CreateScheduleCommand(params));
  } catch (err) {
    if (err.name !== "ConflictException") throw err;
    await client.send(new UpdateScheduleCommand(params));
  }
  return when;
};

const deleteNumberRenewalSchedule = async (recordId) => {
  try {
    await client.send(new DeleteScheduleCommand({ Name: numberRenewalScheduleName(recordId), GroupName: "default" }));
  } catch (err) {
    if (err.name !== "ResourceNotFoundException") throw err;
  }
};

// ── Drip node schedules ───────────────────────────────────────────────────────

const createDripSchedule = async ({ scheduleName, scheduleTime, sessionId, nodeId, eventType = "WABA_DRIP_EXECUTE" }) => {
  const command = new CreateScheduleCommand({
    Name:                 scheduleName,
    GroupName:            "default",
    ScheduleExpression:   `at(${scheduleTime})`,
    FlexibleTimeWindow:   { Mode: "OFF" },
    ActionAfterCompletion: "DELETE",
    Target: {
      Arn:    process.env.SCHEDULE_LAMBDA_ARN,
      RoleArn: process.env.SCHEDULER_ROLE_ARN,
      Input:  JSON.stringify({ type: eventType, sessionId, nodeId }),
    },
  });
  await client.send(command);
  console.log(`[Drip] Schedule created: ${scheduleName} at ${scheduleTime} type=${eventType}`);
};

const deleteDripSchedule = async (scheduleName) => {
  try {
    await client.send(new DeleteScheduleCommand({ Name: scheduleName, GroupName: "default" }));
    console.log(`[Drip] Schedule deleted: ${scheduleName}`);
  } catch (err) {
    if (err.name !== "ResourceNotFoundException") {
      console.error(`[Drip] Error deleting schedule ${scheduleName}:`, err.message);
    }
  }
};

module.exports = {
  createCampaignSchedule,
  deleteCampaignSchedule,
  createEmailBatchSchedule,
  deleteEmailBatchSchedule,
  ensureWabaSessionTimeoutSchedule,
  setNumberRenewalSchedule,
  deleteNumberRenewalSchedule,
  numberRenewalScheduleTime,
  createDripSchedule,
  deleteDripSchedule,
};
