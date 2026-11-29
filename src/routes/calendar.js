const express = require('express');
const router = express.Router();
const { google } = require('googleapis');
const pool = require('../config/db');
const { isAdmin, isAdminOrTherapist } = require('../middleware/auth');

function getOAuth2Client() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_CALLBACK_URL_ADMIN
  );
}

// טוען refresh_token מה-DB ומחזיר OAuth client מוכן — מעדיף אדמין ראשי
async function getStoredOAuthClient() {
  const result = await pool.query(
    'SELECT refresh_token FROM admins WHERE refresh_token IS NOT NULL ORDER BY is_calendar_primary DESC LIMIT 1'
  );
  if (!result.rows[0]?.refresh_token) return null;
  const client = getOAuth2Client();
  client.setCredentials({ refresh_token: result.rows[0].refresh_token });
  return client;
}

async function getClinicCalendarId(calendar) {
  const calendarList = await calendar.calendarList.list();
  const found = calendarList.data.items.find(c => c.summary === 'קליניקה');
  return found?.id || null;
}

// הערה: הסינכרון הוא חד-כיווני בלבד — מהאפליקציה לגוגל קאלנדר.
// endpoint ה-pull הישן (POST /sync, שמשך אירועים מגוגל ל-DB) הוסר בכוונה כדי למנוע מצב שבו
// אירועים שבוטלו/שונו באפליקציה "מוחזרים" ממשיכה של גוגל. גוגל הוא יעד בלבד, לא מקור.
// נשאר stub המחזיר 410 ליתר ביטחון, למקרה שלקוח ישן עדיין קורא ל-endpoint.
router.post('/sync', isAdmin, (req, res) => {
  res.status(410).json({
    error: 'הסינכרון מגוגל בוטל. הסינכרון כעת חד-כיווני בלבד: מהאפליקציה לגוגל. השתמש בכפתור "דחוף לגוגל".',
  });
});

// יצירת אירוע בגוגל קאלנדר ממסד הנתונים
router.post('/event', isAdmin, async (req, res) => {
  const { session_id } = req.body;
  try {
    const sessionResult = await pool.query(
      `SELECT s.*, t.email AS therapist_email, t.name AS therapist_name
       FROM sessions s
       LEFT JOIN therapists t ON s.therapist_id = t.id
       WHERE s.id = $1`,
      [session_id]
    );
    if (!sessionResult.rows[0]) return res.status(404).json({ error: 'פגישה לא נמצאה' });

    const session = sessionResult.rows[0];
    const oauth2Client = await getStoredOAuthClient();
    if (!oauth2Client) {
      return res.status(400).json({ error: 'לא מחובר ל-Google Calendar. היכנס דרך הגדרות כדי לחבר קאלנדר.' });
    }

    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarId = (await getClinicCalendarId(calendar)) || 'primary';

    const event = {
      summary: session.therapist_name || 'לא ידוע',
      start: { dateTime: session.start_time, timeZone: 'Asia/Jerusalem' },
      end: { dateTime: session.end_time, timeZone: 'Asia/Jerusalem' },
      attendees: session.therapist_email ? [{ email: session.therapist_email }] : [],
    };

    const created = await calendar.events.insert({
      calendarId,
      resource: event,
      sendUpdates: 'all',
    });

    await pool.query('UPDATE sessions SET google_event_id = $1 WHERE id = $2', [created.data.id, session_id]);
    res.json({ success: true, googleEventId: created.data.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// דחיפת פגישות ללא google_event_id לגוגל קאלנדר
router.post('/push', isAdmin, async (req, res) => {
  try {
    const oauth2Client = await getStoredOAuthClient();
    if (!oauth2Client) {
      return res.status(400).json({ error: 'לא מחובר ל-Google Calendar. היכנס דרך הגדרות כדי לחבר קאלנדר.' });
    }
    const cal = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarId = await getClinicCalendarId(cal);
    if (!calendarId) return res.status(404).json({ error: 'לא נמצא קאלנדר בשם "קליניקה"' });

    const pending = await pool.query(
      `SELECT s.*, t.name AS therapist_name
       FROM sessions s
       LEFT JOIN therapists t ON s.therapist_id = t.id
       WHERE s.status = 'confirmed' AND s.google_event_id IS NULL`
    );

    let pushed = 0;
    for (const session of pending.rows) {
      try {
        const created = await cal.events.insert({
          calendarId,
          resource: {
            summary: session.therapist_name || 'פגישה',
            start: { dateTime: new Date(session.start_time).toISOString(), timeZone: 'Asia/Jerusalem' },
            end:   { dateTime: new Date(session.end_time).toISOString(),   timeZone: 'Asia/Jerusalem' },
          },
        });
        await pool.query('UPDATE sessions SET google_event_id = $1 WHERE id = $2', [created.data.id, session.id]);
        pushed++;
      } catch (e) {
        console.error('push event error:', session.id, e.message);
      }
    }

    res.json({ success: true, pushed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ניקוי כפילויות: פגישות עם אותו therapist_id + start_time + end_time — שמור את זו עם google_event_id, מחק השאר
router.post('/deduplicate', isAdmin, async (req, res) => {
  try {
    const dupes = await pool.query(`
      SELECT array_agg(id ORDER BY google_event_id NULLS LAST, id) AS ids
      FROM sessions
      WHERE status = 'confirmed'
      GROUP BY therapist_id, start_time, end_time
      HAVING count(*) > 1
    `);

    if (dupes.rows.length === 0) {
      return res.json({ success: true, removed: 0, message: 'לא נמצאו כפילויות' });
    }

    let removed = 0;
    for (const group of dupes.rows) {
      // ids ממוינים: עם google_event_id ראשון — שמור את הראשון, מחק את השאר
      const [keep, ...toDelete] = group.ids;
      if (toDelete.length > 0) {
        await pool.query('DELETE FROM sessions WHERE id = ANY($1)', [toDelete]);
        removed += toDelete.length;
      }
    }

    res.json({ success: true, removed, groups: dupes.rows.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// פונקציה פנימית — כתוב/עדכן פגישה בגוגל קאלנדר (משמשת את sessions route)
async function upsertGoogleEvent(session) {
  try {
    const oauth2Client = await getStoredOAuthClient();
    if (!oauth2Client) return;

    const cal = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarId = await getClinicCalendarId(cal);
    if (!calendarId) return;

    const eventBody = {
      summary: session.therapist_name || 'פגישה',
      start: { dateTime: new Date(session.start_time).toISOString(), timeZone: 'Asia/Jerusalem' },
      end:   { dateTime: new Date(session.end_time).toISOString(),   timeZone: 'Asia/Jerusalem' },
    };

    if (session.google_event_id) {
      await cal.events.update({ calendarId, eventId: session.google_event_id, resource: eventBody });
    } else {
      const created = await cal.events.insert({ calendarId, resource: eventBody });
      await pool.query('UPDATE sessions SET google_event_id = $1 WHERE id = $2', [created.data.id, session.id]);
    }
  } catch (e) {
    console.error('google calendar upsert error:', e.message);
  }
}

async function deleteGoogleEvent(googleEventId) {
  try {
    const oauth2Client = await getStoredOAuthClient();
    if (!oauth2Client) return;
    const cal = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarId = await getClinicCalendarId(cal);
    if (!calendarId) return;
    await cal.events.delete({ calendarId, eventId: googleEventId });
  } catch (e) {
    console.error('google calendar delete error:', e.message);
  }
}

// יצירת אירוע חוזר (שבועי/דו-שבועי) בגוגל — מחזיר את ה-google_event_id של האירוע הראשי
async function createRecurringGoogleEvent({ therapist_name, start_time, end_time, repeat_until, interval_weeks = 1 }) {
  try {
    const oauth2Client = await getStoredOAuthClient();
    if (!oauth2Client) return null;
    const cal = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarId = await getClinicCalendarId(cal);
    if (!calendarId) return null;

    // UNTIL בפורמט UTC YYYYMMDDTHHMMSSZ
    const untilDate = new Date(repeat_until);
    untilDate.setHours(23, 59, 59, 0);
    const until = untilDate.toISOString().replace(/[-:]/g, '').replace('.000', '');

    // INTERVAL נפלט רק כשהתדירות אינה שבועית (ברירת מחדל 1 = כל שבוע)
    const intervalPart = interval_weeks > 1 ? `INTERVAL=${interval_weeks};` : '';

    const eventBody = {
      summary: therapist_name || 'פגישה',
      start: { dateTime: new Date(start_time).toISOString(), timeZone: 'Asia/Jerusalem' },
      end:   { dateTime: new Date(end_time).toISOString(),   timeZone: 'Asia/Jerusalem' },
      recurrence: [`RRULE:FREQ=WEEKLY;${intervalPart}UNTIL=${until}`],
    };

    const created = await cal.events.insert({ calendarId, resource: eventBody });
    return created.data.id;
  } catch (e) {
    console.error('google calendar recurring create error:', e.message);
    return null;
  }
}

// ביטול occurrence בודד מתוך אירוע חוזר בגוגל
async function cancelGoogleOccurrence(googleEventId, start_time) {
  try {
    const oauth2Client = await getStoredOAuthClient();
    if (!oauth2Client) return;
    const cal = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarId = await getClinicCalendarId(cal);
    if (!calendarId) return;

    // לביטול occurrence בודד מתוך סדרה חוזרת: מעדכנים את ה-instance בלבד
    // (eventId_originalStartTime). אסור לעשות patch על ה-eventId הראשי עם status:'cancelled'
    // כי זה יבטל את כל הסדרה.
    const originalStart = new Date(start_time).toISOString();
    const instanceId = `${googleEventId}_${originalStart.replace(/[-:]/g, '').replace('.000Z', 'Z')}`;
    await cal.events.patch({
      calendarId,
      eventId: instanceId,
      resource: { status: 'cancelled' },
    });
  } catch (e) {
    console.error('google calendar cancel occurrence error:', e.message);
  }
}

// עדכון סדרה חוזרת מתאריך מסוים: מסיים את הישנה ויוצר חדשה עם השעות החדשות
async function updateRecurringGoogleSeries({ oldGoogleEventId, newStartTime, newEndTime, repeatUntil, therapistName, intervalWeeks = 1 }) {
  try {
    const oauth2Client = await getStoredOAuthClient();
    if (!oauth2Client) return null;
    const cal = google.calendar({ version: 'v3', auth: oauth2Client });
    const calendarId = await getClinicCalendarId(cal);
    if (!calendarId) return null;

    // סיים את הסדרה הישנה יום לפני תאריך השינוי
    if (oldGoogleEventId) {
      try {
        const existing = await cal.events.get({ calendarId, eventId: oldGoogleEventId });
        const rrule = (existing.data.recurrence || []).find(r => r.startsWith('RRULE:'));
        if (rrule) {
          const dayBefore = new Date(new Date(newStartTime).getTime() - 24 * 60 * 60 * 1000);
          const untilStr = dayBefore.toISOString().replace(/[-:]/g, '').replace('.000', '');
          const newRrule = rrule.replace(/;?UNTIL=[^;]*/i, '') + `;UNTIL=${untilStr}`;
          await cal.events.patch({ calendarId, eventId: oldGoogleEventId, resource: { recurrence: [newRrule] } });
        }
      } catch (e) {
        console.error('google calendar end old series error:', e.message);
      }
    }

    // צור סדרה חדשה
    return await createRecurringGoogleEvent({ therapist_name: therapistName, start_time: newStartTime, end_time: newEndTime, repeat_until: repeatUntil, interval_weeks: intervalWeeks });
  } catch (e) {
    console.error('google calendar update recurring series error:', e.message);
    return null;
  }
}

module.exports = { router, upsertGoogleEvent, deleteGoogleEvent, createRecurringGoogleEvent, cancelGoogleOccurrence, updateRecurringGoogleSeries };
