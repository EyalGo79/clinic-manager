const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { isAdmin, isAdminOrTherapist } = require('../middleware/auth');
const { upsertGoogleEvent, deleteGoogleEvent, createRecurringGoogleEvent, cancelGoogleOccurrence, updateRecurringGoogleSeries, getSeriesGoogleId, cancelGoogleSeriesFrom } = require('./calendar');
const {
  addWeeksIsrael,
  getConflict,
  formatConflictError,
  parseRepeatUntil,
  extendSeriesToDate,
  SeriesConflictError,
} = require('../lib/recurring');
const { isLateChange, hasStarted, applyLateChange } = require('../lib/lateCharge');

// מריץ fn(client) בתוך טרנזקציה
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// GET /api/sessions — מנהל: הכל עם פרטים. מטפל: הכל, אבל פגישות של אחרים ללא פרטים
router.get('/', isAdminOrTherapist, async (req, res) => {
  try {
    const { from, to, therapist_id } = req.query;
    // FullCalendar שולח תאריכים עם +03:00 שנהפך לרווח ב-URL — נשחזר ונמיר ל-UTC
    const parseDate = (s) => s ? new Date(s.replace(' ', '+')).toISOString() : null;
    const fromUTC = parseDate(from);
    const toUTC   = parseDate(to);
    let params = [];
    let conditions = [];

    // מנהל יכול לסנן לפי therapist_id; מטפל — שולף הכל
    if (req.user.role !== 'therapist' && therapist_id) {
      params.push(therapist_id);
      conditions.push(`s.therapist_id = $${params.length}`);
    }
    if (fromUTC) {
      params.push(fromUTC);
      conditions.push(`s.start_time >= $${params.length}`);
    }
    if (toUTC) {
      params.push(toUTC);
      conditions.push(`s.end_time <= $${params.length}`);
    }

    const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

    const result = await pool.query(
      `SELECT s.*, t.name AS therapist_name
       FROM sessions s
       LEFT JOIN therapists t ON s.therapist_id = t.id
       ${whereClause}
       ORDER BY s.start_time`,
      params
    );

    if (req.user.role === 'therapist') {
      // פגישות של מטפלים אחרים — מסיר פרטים
      const myId = req.user.id;
      const rows = result.rows
        .filter(s => s.therapist_id === myId || s.status === 'confirmed')
        .map(s => {
        if (s.therapist_id === myId) return s;
        return {
          id: s.id,
          start_time: s.start_time,
          end_time: s.end_time,
          status: s.status,
          therapist_id: null,
          therapist_name: null,
          notes: null,
          google_event_id: null,
          series_id: null,
          _other: true,
        };
      });
      return res.json(rows);
    }

    res.json(result.rows);
  } catch (err) {
    console.error('[sessions GET] error:', err.message, err.stack);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sessions — יצירת פגישה חדשה
router.post('/', isAdminOrTherapist, async (req, res) => {
  const { therapist_id, start_time, end_time, notes, google_event_id, force } = req.body;
  if (!therapist_id || !start_time || !end_time) {
    return res.status(400).json({ error: 'therapist_id, start_time ו-end_time הם חובה' });
  }
  // מטפל יכול ליצור רק עבור עצמו
  if (req.user.role === 'therapist' && req.user.id !== parseInt(therapist_id, 10)) {
    return res.status(403).json({ error: 'אין הרשאה' });
  }
  if (new Date(start_time) >= new Date(end_time)) {
    return res.status(400).json({ error: 'שעת סיום חייבת להיות אחרי שעת התחלה' });
  }

  const adminForce = req.user.role === 'admin' && force === true;

  try {
    if (!adminForce) {
      const conflict = await getConflict(therapist_id, start_time, end_time);
      if (conflict) {
        return res.status(409).json({ error: formatConflictError(conflict) });
      }
    }

    const result = await pool.query(
      `INSERT INTO sessions (therapist_id, start_time, end_time, notes, google_event_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [therapist_id, start_time, end_time, notes || null, google_event_id || null]
    );
    const session = result.rows[0];
    // כתוב לגוגל ברקע
    const therapistRes = await pool.query('SELECT name FROM therapists WHERE id = $1', [therapist_id]);
    upsertGoogleEvent({ ...session, therapist_name: therapistRes.rows[0]?.name });
    res.status(201).json(session);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/sessions/:id — עדכון פגישה
router.put('/:id', isAdminOrTherapist, async (req, res) => {
  const { start_time, end_time, notes, update_series, repeat_until, force, waive_charge } = req.body;
  try {
    const existing = await pool.query('SELECT * FROM sessions WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'לא נמצא' });

    const session = existing.rows[0];
    // מטפל יכול לערוך רק את הפגישות שלו, ורק פגישה פעילה שעוד לא התחילה
    if (req.user.role === 'therapist') {
      if (req.user.id !== session.therapist_id) {
        return res.status(403).json({ error: 'אין הרשאה' });
      }
      if (session.status !== 'confirmed') {
        return res.status(400).json({ error: 'ניתן לערוך רק פגישה פעילה' });
      }
      if (hasStarted(session)) {
        return res.status(400).json({ error: 'לא ניתן לשנות פגישה שכבר התחילה או עברה' });
      }
    }
    // מנהל יכול לפטור מחיוב על שינוי מאוחר (כמו בביטול)
    const adminWaive = req.user.role === 'admin' && waive_charge === true;
    const newStart = start_time || session.start_time;
    const newEnd = end_time || session.end_time;

    if (new Date(newStart) >= new Date(newEnd)) {
      return res.status(400).json({ error: 'שעת סיום חייבת להיות אחרי שעת התחלה' });
    }

    const adminForce = req.user.role === 'admin' && force === true;

    // עדכון סדרה עתידית — שנה שעות על כל הפגישות מהיום הזה קדימה
    if (update_series && session.series_id && start_time && end_time) {
      const origStart = new Date(session.start_time);
      const origEnd = new Date(session.end_time);
      const newStartDate = new Date(start_time);
      const newEndDate = new Date(end_time);
      // חשב את ה-offset בשעות/דקות ביחס לפגישה המקורית
      const startDiffMs = newStartDate - origStart;
      const durationMs = newEndDate - newStartDate;

      const futureRes = await pool.query(
        `SELECT * FROM sessions WHERE series_id = $1 AND start_time >= $2 AND status = 'confirmed' ORDER BY start_time`,
        [session.series_id, session.start_time]
      );

      if (!adminForce) {
        for (const occ of futureRes.rows) {
          const occNewStart = new Date(new Date(occ.start_time).getTime() + startDiffMs);
          const occNewEnd = new Date(occNewStart.getTime() + durationMs);
          const conflict = await getConflict(session.therapist_id, occNewStart, occNewEnd, occ.id);
          if (conflict) {
            const occDate = occNewStart.toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'long' });
            return res.status(409).json({ error: `קונפליקט בתאריך ${occDate}: ${formatConflictError(conflict)}` });
          }
        }
      }

      // הזזת המופעים + חיוב על שינוי מאוחר (בפועל רק המופע הקרוב יכול להיות מאוחר) — בטרנזקציה אחת
      const lateChargeMinutes = await withTransaction(async (client) => {
        let charged = 0;
        for (const occ of futureRes.rows) {
          const occNewStart = new Date(new Date(occ.start_time).getTime() + startDiffMs);
          const occNewEnd = new Date(occNewStart.getTime() + durationMs);
          const { originalEnd, chargedMinutes } = await applyLateChange(client, occ, occNewStart, occNewEnd, { waive: adminWaive });
          charged += chargedMinutes;
          await client.query(
            `UPDATE sessions SET start_time = $1, end_time = $2, notes = COALESCE($3, notes), original_end_time = $4 WHERE id = $5`,
            [occNewStart, occNewEnd, notes, originalEnd, occ.id]
          );
        }
        return charged;
      });

      // התאריך האחרון בסדרה אחרי ההזזה (למיקום ההארכה/הקיצור)
      const lastAfterShiftRes = await pool.query(
        `SELECT start_time FROM sessions WHERE series_id = $1 AND status = 'confirmed' ORDER BY start_time DESC LIMIT 1`,
        [session.series_id]
      );
      const lastStartAfterShift = lastAfterShiftRes.rows[0] ? new Date(lastAfterShiftRes.rows[0].start_time) : null;

      let created = 0;
      if (repeat_until) {
        const untilDate = parseRepeatUntil(repeat_until);
        if (lastStartAfterShift && untilDate < lastStartAfterShift) {
          // קיצור — מחק פגישות מעבר לתאריך
          await pool.query(
            `DELETE FROM sessions WHERE series_id = $1 AND start_time > $2 AND status = 'confirmed'`,
            [session.series_id, untilDate]
          );
        } else if (lastStartAfterShift && untilDate > lastStartAfterShift) {
          // הארכה — צור את המופעים החסרים עד התאריך החדש.
          // extendSeriesToDate גם מעדכן את אירוע גוגל עם UNTIL החדש.
          try {
            const result = await extendSeriesToDate({
              seriesId: session.series_id,
              therapistId: session.therapist_id,
              untilDate,
              mode: 'abort',
              force: adminForce,
            });
            created = result.created;
          } catch (e) {
            if (e.isSeriesConflict) return res.status(409).json({ error: e.message });
            throw e;
          }
        }
      }

      // עדכן את אירוע גוגל לסדרה (למקרה של הזזת שעות או קיצור — ההארכה כבר טיפלה בגוגל בעצמה)
      if (created === 0) {
        // זמן ההתחלה החדש של המופע הראשון שהוזז (futureRes מחזיק את הזמנים *לפני* ההזזה)
        const firstShiftedStart = futureRes.rows[0]
          ? new Date(new Date(futureRes.rows[0].start_time).getTime() + startDiffMs)
          : new Date(newStart);
        // האירוע החוזר שמכסה את המופע הזה (לא סתם אחד מהסדרה)
        const seriesGoogleId = await getSeriesGoogleId(session.series_id, firstShiftedStart);
        // שמר על תדירות הסדרה (שבועי/דו-שבועי) ביצירה המחודשת בגוגל
        const intervalRes = await pool.query(
          `SELECT interval_weeks FROM sessions WHERE series_id = $1 ORDER BY start_time LIMIT 1`,
          [session.series_id]
        );
        const seriesInterval = intervalRes.rows[0]?.interval_weeks || 1;
        const therapistRes2 = await pool.query('SELECT name FROM therapists WHERE id = $1', [session.therapist_id]);
        // תאריך הסיום החדש של הסדרה אחרי ההזזה/הקיצור
        const lastRes = await pool.query(
          `SELECT start_time FROM sessions WHERE series_id = $1 AND status = 'confirmed' ORDER BY start_time DESC LIMIT 1`,
          [session.series_id]
        );
        const lastOcc = lastRes.rows[0];
        const newGoogleId = await updateRecurringGoogleSeries({
          oldGoogleEventId: seriesGoogleId,
          newStartTime: firstShiftedStart.toISOString(),
          newEndTime: new Date(firstShiftedStart.getTime() + durationMs).toISOString(),
          repeatUntil: lastOcc ? new Date(lastOcc.start_time).toISOString().slice(0, 10) : null,
          therapistName: therapistRes2.rows[0]?.name,
          intervalWeeks: seriesInterval,
        });
        // עדכן google_event_id על הפגישה הראשונה בסדרה העתידית
        if (newGoogleId && futureRes.rows[0]) {
          await pool.query('UPDATE sessions SET google_event_id = $1 WHERE id = $2', [newGoogleId, futureRes.rows[0].id]);
        }
      }

      return res.json({ updated: futureRes.rows.length, created, late_charge_minutes: lateChargeMinutes });
    }

    if (!adminForce) {
      const conflict = await getConflict(session.therapist_id, newStart, newEnd, session.id);
      if (conflict) {
        return res.status(409).json({ error: formatConflictError(conflict) });
      }
    }

    // שינוי מאוחר (הזזה/קיצור פחות מ-24 שעות לפני הפגישה) — הזמן המקורי שהתפנה
    // נשמר כרשומת חיוב נפרדת, שהמנהל יכול לבטל. ראה lib/lateCharge.js.
    const { updated, lateChargeMinutes } = await withTransaction(async (client) => {
      const { originalEnd, chargedMinutes } = await applyLateChange(client, session, newStart, newEnd, { waive: adminWaive });
      const result = await client.query(
        `UPDATE sessions
         SET start_time = $1, end_time = $2, notes = COALESCE($3, notes), original_end_time = $4
         WHERE id = $5
         RETURNING *`,
        [newStart, newEnd, notes, originalEnd, req.params.id]
      );
      return { updated: result.rows[0], lateChargeMinutes: chargedMinutes };
    });
    const therapistRes = await pool.query('SELECT name FROM therapists WHERE id = $1', [session.therapist_id]);
    // עדכן גוגל רק אם יש google_event_id ישיר על הפגישה (לא סדרה)
    if (updated.google_event_id) {
      upsertGoogleEvent({ ...updated, therapist_name: therapistRes.rows[0]?.name });
    }
    res.json({ ...updated, late_charge_minutes: lateChargeMinutes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sessions/recurring — יצירת סדרת פגישות חוזרות (שבועי/דו-שבועי)
router.post('/recurring', isAdminOrTherapist, async (req, res) => {
  const { therapist_id, start_time, end_time, notes, repeat_until, force } = req.body;
  if (!therapist_id || !start_time || !end_time || !repeat_until) {
    return res.status(400).json({ error: 'therapist_id, start_time, end_time ו-repeat_until הם חובה' });
  }
  // interval_weeks: 1=שבועי (ברירת מחדל), 2=דו-שבועי
  const intervalWeeks = parseInt(req.body.interval_weeks, 10) || 1;
  if (![1, 2].includes(intervalWeeks)) {
    return res.status(400).json({ error: 'interval_weeks חייב להיות 1 או 2' });
  }
  if (req.user.role === 'therapist' && req.user.id !== parseInt(therapist_id, 10)) {
    return res.status(403).json({ error: 'אין הרשאה' });
  }
  try {
  const start = new Date(start_time);
  const end = new Date(end_time);
  // repeat_until מגיע כתאריך בלבד ("YYYY-MM-DD") — מוסיפים סוף היום בשעון ישראל
  const until = new Date(
    repeat_until.length === 10 ? `${repeat_until}T23:59:59+03:00` : repeat_until
  );
  if (start >= end) {
    return res.status(400).json({ error: 'שעת סיום חייבת להיות אחרי שעת התחלה' });
  }
  if (until < start) {
    return res.status(400).json({ error: 'תאריך הסיום חייב להיות אחרי תאריך ההתחלה' });
  }

  // בנה רשימת כל המועדים — מקדמים לפי התדירות תוך שמירה על שעת-הקיר בישראל
  const duration = end - start;
  const occurrences = [];
  let cur = new Date(start);
  while (cur <= until) {
    const occStart = new Date(cur);
    const occEnd = new Date(cur.getTime() + duration);
    occurrences.push({ start: occStart, end: occEnd });
    cur = addWeeksIsrael(cur, intervalWeeks);
  }

  if (occurrences.length === 0) {
    return res.status(400).json({ error: 'לא נמצאו מועדים בטווח שנבחר' });
  }

  const adminForce = req.user.role === 'admin' && force === true;

  // בדוק קונפליקטים לכל המועדים לפני הכנסה
  if (!adminForce) {
    for (const occ of occurrences) {
      const conflict = await getConflict(therapist_id, occ.start, occ.end);
      if (conflict) {
        const occDate = occ.start.toLocaleDateString('he-IL', {
          timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'long',
        });
        return res.status(409).json({
          error: `קונפליקט בתאריך ${occDate}: ${formatConflictError(conflict)}`,
        });
      }
    }
  }

  // הכנס את כל הפגישות עם series_id משותף
  const seriesId = require('crypto').randomUUID();
  const therapistRes = await pool.query('SELECT name FROM therapists WHERE id = $1', [therapist_id]);
  const therapistName = therapistRes.rows[0]?.name;

  // צור אירוע חוזר אחד בגוגל עבור כל הסדרה
  const recurringGoogleId = await createRecurringGoogleEvent({
    therapist_name: therapistName,
    start_time: occurrences[0].start,
    end_time: occurrences[0].end,
    repeat_until: repeat_until,
    interval_weeks: intervalWeeks,
  });

  const inserted = [];
  for (let i = 0; i < occurrences.length; i++) {
    const occ = occurrences[i];
    const googleId = i === 0 ? recurringGoogleId : null;
    const result = await pool.query(
      `INSERT INTO sessions (therapist_id, start_time, end_time, notes, series_id, google_event_id, interval_weeks)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [therapist_id, occ.start, occ.end, notes || null, seriesId, googleId, intervalWeeks]
    );
    inserted.push(result.rows[0]);
  }

  res.status(201).json({ count: inserted.length, series_id: seriesId, sessions: inserted });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sessions/:id/cancel — ביטול פגישה (מנהל או מטפל שלו)
router.post('/:id/cancel', isAdminOrTherapist, async (req, res) => {
  const { waive_charge, cancel_series } = req.body;
  try {
    const existing = await pool.query('SELECT * FROM sessions WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'לא נמצא' });

    const session = existing.rows[0];

    // מטפל יכול לבטל רק את שלו
    if (req.user.role === 'therapist' && req.user.id !== session.therapist_id) {
      return res.status(403).json({ error: 'אין הרשאה' });
    }
    if (session.status !== 'confirmed') {
      return res.status(400).json({ error: 'הפגישה כבר בוטלה' });
    }
    // מטפל לא יכול לבטל פגישה שכבר התחילה/עברה (אחרת היא נעלמת מהחיוב).
    // מנהל יכול — לתיקון טעויות.
    if (req.user.role === 'therapist' && hasStarted(session)) {
      return res.status(400).json({ error: 'לא ניתן לבטל פגישה שכבר התחילה או עברה' });
    }

    const adminWaive = req.user.role === 'admin' && waive_charge === true;
    // ביטול פחות מ-24 שעות לפני — מחויב (אלא אם נקבעה בשעה האחרונה), ורק מנהל יכול לפטור
    const isLateCancel = isLateChange(session);
    const newStatus = isLateCancel && !adminWaive ? 'cancelled_charged' : 'cancelled';
    const charged = newStatus === 'cancelled_charged';

    // ביטול פגישות עתידיות בסדרה (כולל הנוכחית). כלל הביטול המאוחר חל על הנוכחית —
    // המופעים הבאים רחוקים לפחות שבוע ולכן תמיד בחינם.
    if (cancel_series && session.series_id) {
      await withTransaction(async (client) => {
        await client.query(
          `UPDATE sessions SET status = 'cancelled', cancelled_at = NOW()
           WHERE series_id = $1 AND start_time > $2 AND status = 'confirmed'`,
          [session.series_id, session.start_time]
        );
        await client.query(
          `UPDATE sessions SET status = $1, cancelled_at = NOW(), cancellation_waived = $2 WHERE id = $3`,
          [newStatus, adminWaive, session.id]
        );
      });
      // בגוגל: מסיים את הסדרה לפני המופע הזה (ההיסטוריה נשמרת) — ברקע
      cancelGoogleSeriesFrom(session.series_id, session.start_time);
      return res.json({
        message: charged
          ? 'הפגישות העתידיות בסדרה בוטלו. הפגישה הקרובה בוטלה פחות מ-24 שעות מראש — תחויב'
          : 'הפגישות העתידיות בסדרה בוטלו',
        charged,
      });
    }

    const result = await pool.query(
      `UPDATE sessions
       SET status = $1, cancelled_at = NOW(), cancellation_waived = $2
       WHERE id = $3
       RETURNING *`,
      [newStatus, adminWaive, req.params.id]
    );

    // מחק/בטל מגוגל קאלנדר ברקע
    if (session.series_id) {
      const seriesGoogleId = await getSeriesGoogleId(session.series_id, session.start_time);
      if (seriesGoogleId) cancelGoogleOccurrence(seriesGoogleId, session.start_time);
    } else if (session.google_event_id) {
      deleteGoogleEvent(session.google_event_id);
    }

    res.json({
      session: result.rows[0],
      charged,
      message: charged
        ? 'הפגישה בוטלה פחות מ-24 שעות מראש — תחויב'
        : 'הפגישה בוטלה ללא חיוב',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sessions/:id/waive — ביטול חיוב (מנהל בלבד):
//   * פגישה מבוטלת-מחויבת (כולל רשומת "חיוב על שינוי מאוחר") → בוטל ללא חיוב;
//   * פגישה מאושרת עם חיוב קיצור מאוחר במנגנון הישן (original_end_time) → מחויבת לפי הזמן בפועל.
router.post('/:id/waive', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE sessions
       SET status = CASE WHEN status = 'cancelled_charged' THEN 'cancelled' ELSE status END,
           cancellation_waived = CASE WHEN status = 'cancelled_charged' THEN true ELSE cancellation_waived END,
           original_end_time = NULL
       WHERE id = $1
         AND (status = 'cancelled_charged' OR (status = 'confirmed' AND original_end_time IS NOT NULL))
       RETURNING *`,
      [req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'לא נמצא או לא מחויב' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
