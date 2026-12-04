require("dotenv").config();

const { google } = require('googleapis');
// const { getConfig } = require("./getConfig");

async function createGoogleMeetEvent(user, meetingObj, timezone = 'UTC') {
  // const {GOOGLE_CLIENT_ID, GOOGLE_REDIRECT_URI} = getConfig()
  const oauth2Client = new google.auth.OAuth2(
    // GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
    // GOOGLE_REDIRECT_URI
  );

  if (!user.googleAccessToken) {
    throw new Error("Google account not connected");
  }

  oauth2Client.setCredentials({
    access_token: user.googleAccessToken,
    refresh_token: user.googleRefreshToken,
  });

  const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

  const event = {
    summary: meetingObj.meetingTitle || 'Online Meeting',
    description: meetingObj.meetingDescription || '',
    start: {
      dateTime: new Date(meetingObj.meetingStartDate).toISOString(),
      timeZone: timezone,
    },
    end: {
      dateTime: new Date(meetingObj.meetingEndDate || meetingObj.meetingStartDate).toISOString(),
      timeZone: timezone,
    },
    conferenceData: {
      createRequest: {
        requestId: `meet_${Date.now()}`,
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    },
  };

  try {
    const response = await calendar.events.insert({
      calendarId: 'primary',
      resource: event,
      conferenceDataVersion: 1,
    });

    const data = response.data;
    // hangoutLink is deprecated in some API versions — fall back to entryPoints
    const meetLink =
      data?.hangoutLink ||
      data?.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri ||
      null;

    console.log(`[googleCalendar] event created id=${data?.id} meetLink=${meetLink}`);
    return meetLink;
  } catch (error) {
    console.error('[googleCalendar] Calendar API Error:', error?.response?.data || error.message);
    return null;
  }
}

module.exports = { createGoogleMeetEvent };
