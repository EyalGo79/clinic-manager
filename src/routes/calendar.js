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

    // פגישות בודדות בלבד. פגישה בסדרה מיוצגת בגוגל ע"י אירוע חוזר אחד (ששמור על
    // המופע הראשון), ולכן למופעים האחרים אין google_event_id בכוונה — דחיפה שלהם
    // הייתה יוצרת אירוע כפול לכל מופע.
    const pending = await pool.query(
      `SELECT s.*, t.name AS therapist_name
       FROM sessions s
       LEFT JOIN therapists t ON s.therapist_id = t.id
       WHERE s.status = 'confirmed' AND s.google_event_id IS NULL AND s.series_id IS NULL`
    );

    // סדרות שאין להן אף אירוע בגוגל (למשל יצירת האירוע החוזר נכשלה) — צור אירוע חוזר.
    const orphanSeries = await pool.query(
      `SELECT series_id FROM sessions
       WHERE series_id IS NOT NULL
       GROUP BY series_id
       HAVING bool_and(google_event_id IS NULL)
          AND bool_or(status = 'confirmed' AND start_time > NOW())`
    );
    let pushedSeries = 0;
    for (const { series_id } of orphanSeries.rows) {
      try {
        if (await pushSeriesToGoogle(series_id)) pushedSeries++;
      } catch (e) {
        console.error('push series error:', series_id, e.message);
      }
    }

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

    res.json({ success: true, pushed: pushed + pushedSeries, pushedSeries });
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

    // סדרה שמיוצגת באירועים בודדים (ולא באירוע חוזר) — מוחקים את האירוע של המופע עצמו
    const ev = await cal.events.get({ calendarId, eventId: googleEventId });
    if (!(ev.data.recurrence || []).length) {
      await cal.events.delete({ calendarId, eventId: googleEventId });
      return;
    }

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

// מחזיר { cal, calendarId } או null אם אין חיבור לגוגל / אין קאלנדר "קליניקה".
async function getCalendarContext() {
  const oauth2Client = await getStoredOAuthClient();
  if (!oauth2Client) return null;
  const cal = google.calendar({ version: 'v3', auth: oauth2Client });
  const calendarId = await getClinicCalendarId(cal);
  return calendarId ? { cal, calendarId } : null;
}

// פורמט UNTIL של RRULE ב-UTC: YYYYMMDDTHHMMSSZ
function toRRuleUntil(date) {
  return new Date(date).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

// ה-google_event_id של האירוע החוזר שמכסה את המופע שמתחיל ב-atTime.
// לסדרה יכולים להיות כמה אירועים חוזרים (אחרי הזזת שעות/הארכה נוצר אירוע חדש מאותו מופע
// והלאה), והאירוע הנכון הוא האחרון שמתחיל לא אחרי המופע.
async function getSeriesGoogleId(seriesId, atTime) {
  const r = await pool.query(
    `SELECT google_event_id FROM sessions
     WHERE series_id = $1 AND google_event_id IS NOT NULL AND start_time <= $2
     ORDER BY start_time DESC LIMIT 1`,
    [seriesId, atTime]
  );
  return r.rows[0]?.google_event_id || null;
}

// ביטול סדרה בגוגל מהמופע שמתחיל ב-fromTime והלאה (כולל):
//   * אירועים חוזרים שמתחילים ב-fromTime או אחריו — נמחקים (ומנוקה ה-id ב-DB);
//   * האירוע שמכסה את fromTime ומתחיל לפניו — מקוצר (UNTIL) כך שייגמר לפני fromTime,
//     כדי שההיסטוריה בגוגל תישמר.
async function cancelGoogleSeriesFrom(seriesId, fromTime) {
  try {
    const ctx = await getCalendarContext();
    if (!ctx) return;
    const { cal, calendarId } = ctx;
    const from = new Date(fromTime);

    const rows = await pool.query(
      `SELECT id, google_event_id, start_time FROM sessions
       WHERE series_id = $1 AND google_event_id IS NOT NULL
       ORDER BY start_time`,
      [seriesId]
    );
    const before = rows.rows.filter(r => new Date(r.start_time) < from);
    const after  = rows.rows.filter(r => new Date(r.start_time) >= from);

    for (const r of after) {
      try {
        await cal.events.delete({ calendarId, eventId: r.google_event_id });
      } catch (e) {
        if (![404, 410].includes(e.code)) throw e;
      }
      await pool.query('UPDATE sessions SET google_event_id = NULL WHERE id = $1', [r.id]);
    }

    const covering = before[before.length - 1];
    if (covering) {
      const existing = await cal.events.get({ calendarId, eventId: covering.google_event_id });
      const rrule = (existing.data.recurrence || []).find(x => x.startsWith('RRULE:'));
      if (rrule) {
        const until = toRRuleUntil(new Date(from.getTime() - 1000));
        const newRrule = rrule.replace(/;?UNTIL=[^;]*/i, '') + `;UNTIL=${until}`;
        await cal.events.patch({ calendarId, eventId: covering.google_event_id, resource: { recurrence: [newRrule] } });
      }
    }
  } catch (e) {
    console.error('google calendar cancel series error:', e.message);
  }
}

// יוצר אירוע חוזר בגוגל לסדרה שאין לה אף אירוע, ומבטל בו את המופעים שבוטלו ב-DB.
// מחזיר true אם נוצר אירוע.
async function pushSeriesToGoogle(seriesId) {
  const r = await pool.query(
    `SELECT s.id, s.start_time, s.end_time, s.status, s.interval_weeks, t.name AS therapist_name
     FROM sessions s LEFT JOIN therapists t ON s.therapist_id = t.id
     WHERE s.series_id = $1 AND s.late_change_charge = false
     ORDER BY s.start_time`,
    [seriesId]
  );
  const confirmed = r.rows.filter(x => x.status === 'confirmed');
  if (!confirmed.length) return false;
  const first = confirmed[0];
  const last = confirmed[confirmed.length - 1];

  const googleId = await createRecurringGoogleEvent({
    therapist_name: first.therapist_name,
    start_time: first.start_time,
    end_time: first.end_time,
    repeat_until: new Date(last.start_time).toISOString().slice(0, 10),
    interval_weeks: first.interval_weeks || 1,
  });
  if (!googleId) return false;
  await pool.query('UPDATE sessions SET google_event_id = $1 WHERE id = $2', [googleId, first.id]);

  // מופעים מבוטלים בתוך טווח הסדרה — בטל אותם גם בגוגל
  for (const x of r.rows) {
    if (x.status === 'confirmed') continue;
    const t = new Date(x.start_time);
    if (t <= new Date(first.start_time) || t >= new Date(last.start_time)) continue;
    await cancelGoogleOccurrence(googleId, x.start_time);
  }
  return true;
}

module.exports = {
  router,
  upsertGoogleEvent,
  deleteGoogleEvent,
  createRecurringGoogleEvent,
  cancelGoogleOccurrence,
  updateRecurringGoogleSeries,
  getSeriesGoogleId,
  cancelGoogleSeriesFrom,
  getCalendarContext,
  pushSeriesToGoogle,
};
