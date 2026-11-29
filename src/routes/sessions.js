const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { isAdmin, isAdminOrTherapist } = require('../middleware/auth');
const { upsertGoogleEvent, deleteGoogleEvent, createRecurringGoogleEvent, cancelGoogleOccurrence, updateRecurringGoogleSeries } = require('./calendar');

const BUFFER_MINUTES = 15; // רבע שעה מינימום בין פגישות של מטפלים שונים
const SAME_THERAPIST_MIN_GAP_MINUTES = 90; // בין שני טיפולים של אותו מטפל באותו יום: 0 (צמוד) או ≥ 90 דק'
const LATE_CANCEL_HOURS = 24;

// הפרש (בדקות) בין UTC לשעון ישראל ב-instant נתון. חיובי = ישראל לפני UTC.
// משתמשים בו כדי לקדם שבוע תוך שמירה על אותה שעת-קיר בישראל (מעבר שעון קיץ/חורף).
function israelOffsetMinutes(date) {
  // en-US עם timeZone מחזיר את הזמן המקומי בישראל; ההפרש מול ה-UTC של אותו instant הוא ה-offset.
  const utc = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const il  = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' }));
  return Math.round((il - utc) / 60000);
}

// מקדם instant ב-N שבועות תוך שמירה על אותה שעת-קיר בישראל.
// הוספת weeks*7*24 שעות שומרת על instant קבוע ב-UTC, אבל אם חל מעבר שעון בין שתי הנקודות
// שעת-הקיר בישראל תזוז בשעה — לכן מתקנים לפי הפרש ה-offset.
function addWeeksIsrael(date, weeks = 1) {
  const before = israelOffsetMinutes(date);
  const naive  = new Date(date.getTime() + weeks * 7 * 24 * 60 * 60 * 1000);
  const after  = israelOffsetMinutes(naive);
  // אם ישראל עברה מ-UTC+2 ל-UTC+3 (after>before), שעת-הקיר קפצה קדימה → נחזיר אחורה.
  return new Date(naive.getTime() - (after - before) * 60000);
}
// שבוע בודד — שמירה על קריאות קיימות.
function addWeekIsrael(date) {
  return addWeeksIsrael(date, 1);
}

// בדיקת חפיפה + בופר — מחזיר { type, conflict } או null.
// type: 'overlap_same' | 'overlap_other' | 'same_day_gap'
//
// הערה על אזור זמן: עמודות sessions.start_time / end_time הן TIMESTAMP without time zone
// אבל הקוד מאחסן בהן ערכי UTC (ה-driver של node-postgres כותב Date כ-UTC). כדי להימנע
// מהמרות tz מבלבלות ב-SQL, אנחנו מושכים שורות מועמדות ומבצעים את חישובי ה-gap ב-JS,
// שם Date תמיד מייצג instant חד-משמעי (ms מאז epoch).
async function getConflict(therapistId, startTime, endTime, excludeId = null) {
  const newStart = new Date(startTime);
  const newEnd   = new Date(endTime);
  const bufferMs = BUFFER_MINUTES * 60 * 1000;
  const minGapMs = SAME_THERAPIST_MIN_GAP_MINUTES * 60 * 1000;
  const bufferedStart = new Date(newStart.getTime() - bufferMs);
  const bufferedEnd   = new Date(newEnd.getTime()   + bufferMs);

  // 1) חפיפה ממש עם פגישה של אותו מטפל
  const sameTherapist = await pool.query(`
    SELECT id, start_time, end_time FROM sessions
    WHERE therapist_id = $1 AND status = 'confirmed' AND id != $2
      AND start_time < $3 AND end_time > $4
    LIMIT 1
  `, [therapistId, excludeId || 0, endTime, startTime]);
  if (sameTherapist.rows.length > 0) {
    return { type: 'overlap_same', conflict: sameTherapist.rows[0] };
  }

  // 2) חפיפה או מרווח קטן מדי עם פגישה של מטפל אחר
  // מרווח = הפרש בין סוף הקיימת לתחילת החדשה (או להפך). חפיפה = מרווח שלילי.
  const otherTherapist = await pool.query(`
    SELECT s.id, s.start_time, s.end_time, t.name AS therapist_name
    FROM sessions s
    LEFT JOIN therapists t ON s.therapist_id = t.id
    WHERE s.therapist_id != $1 AND s.status = 'confirmed' AND s.id != $2
      AND s.start_time < $3 AND s.end_time > $4
    LIMIT 1
  `, [therapistId, excludeId || 0, bufferedEnd, bufferedStart]);
  if (otherTherapist.rows.length > 0) {
    const other = otherTherapist.rows[0];
    const otherStart = new Date(other.start_time);
    const otherEnd   = new Date(other.end_time);
    // בדוק שיש חפיפה ממש או מרווח קטן מ-buffer
    const gap = otherEnd <= newStart ? newStart - otherEnd : otherStart - newEnd;
    if (gap < bufferMs) {
      return { type: 'overlap_other', conflict: other };
    }
  }

  // 3) פגישה אחרת של אותו מטפל באותו יום קלנדרי (Asia/Jerusalem) —
  //    הפער מותר רק אם הוא 0 (צמוד) או ≥ SAME_THERAPIST_MIN_GAP_MINUTES.
  //    מושכים את כל הפגישות של המטפל בטווח של ±יומיים מהזמן הנדרש (טווח שמרני שמכסה
  //    את כל ה-tz offsets האפשריים) ומסננים ב-JS.
  const windowMs = 36 * 60 * 60 * 1000; // 36h משני הצדדים — מספיק כדי לכסות כל יום קלנדרי
  const windowStart = new Date(newStart.getTime() - windowMs);
  const windowEnd   = new Date(newEnd.getTime()   + windowMs);
  const candidates = await pool.query(`
    SELECT id, start_time, end_time FROM sessions
    WHERE therapist_id = $1 AND status = 'confirmed' AND id != $2
      AND start_time >= $3 AND start_time <= $4
  `, [therapistId, excludeId || 0, windowStart, windowEnd]);

  // יום קלנדרי בשעון ישראל בפורמט YYYY-MM-DD
  const ilDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const newDay = ilDay(newStart);

  for (const row of candidates.rows) {
    if (ilDay(row.start_time) !== newDay) continue;
    const exStart = new Date(row.start_time);
    const exEnd   = new Date(row.end_time);
    // gap לפי הסדר היחסי. חפיפה כבר נשללה למעלה, אז כאן אחד משני הצדדים תופס.
    let gapMs = null;
    if (exEnd <= newStart) gapMs = newStart - exEnd;       // הקיימת לפני החדשה
    else if (exStart >= newEnd) gapMs = exStart - newEnd;  // הקיימת אחרי החדשה
    if (gapMs !== null && gapMs > 0 && gapMs < minGapMs) {
      return { type: 'same_day_gap', conflict: row };
    }
  }

  return null;
}

// בונה הודעת שגיאה קריאה למשתמש מתוך תוצאת getConflict.
function formatConflictError(result) {
  const { type, conflict } = result;
  const fmtTime = (d) => new Date(d).toLocaleTimeString('he-IL', {
    timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit',
  });
  const fmtDate = (d) => new Date(d).toLocaleDateString('he-IL', {
    timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'long',
  });
  const start = fmtTime(conflict.start_time);
  const end   = fmtTime(conflict.end_time);
  const date  = fmtDate(conflict.start_time);

  if (type === 'overlap_same') {
    return `קיימת לך כבר פגישה ב-${date} בין ${start} ל-${end}.`;
  }
  if (type === 'overlap_other') {
    const who = conflict.therapist_name ? ` של ${conflict.therapist_name}` : '';
    return `קיימת פגישה${who} ב-${date} בין ${start} ל-${end} — נדרש מרווח של ${BUFFER_MINUTES} דקות לפחות.`;
  }
  if (type === 'same_day_gap') {
    return `יש לך באותו יום פגישה בין ${start} ל-${end}. ` +
           `פגישה נוספת חייבת להיות צמודה אליה, או בהפרש של לפחות ${SAME_THERAPIST_MIN_GAP_MINUTES / 60} שעות.`;
  }
  return 'קיימת פגישה מתנגשת.';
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
  const { start_time, end_time, notes, update_series, repeat_until, force } = req.body;
  try {
    const existing = await pool.query('SELECT * FROM sessions WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'לא נמצא' });

    const session = existing.rows[0];
    // מטפל יכול לערוך רק את הפגישות שלו
    if (req.user.role === 'therapist' && req.user.id !== session.therapist_id) {
      return res.status(403).json({ error: 'אין הרשאה' });
    }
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

      for (const occ of futureRes.rows) {
        const occNewStart = new Date(new Date(occ.start_time).getTime() + startDiffMs);
        const occNewEnd = new Date(occNewStart.getTime() + durationMs);
        await pool.query(
          `UPDATE sessions SET start_time = $1, end_time = $2, notes = COALESCE($3, notes) WHERE id = $4`,
          [occNewStart, occNewEnd, notes, occ.id]
        );
      }

      // אם צוין תאריך סיום חדש — מחק פגישות מעבר לתאריך
      if (repeat_until) {
        const untilDate = new Date(
          repeat_until.length === 10 ? `${repeat_until}T23:59:59+03:00` : repeat_until
        );
        await pool.query(
          `DELETE FROM sessions WHERE series_id = $1 AND start_time > $2 AND status = 'confirmed'`,
          [session.series_id, untilDate]
        );
      }

      // עדכן גוגל — סיים את הסדרה הישנה וצור חדשה מהתאריך החדש
      const seriesRes = await pool.query(
        `SELECT google_event_id FROM sessions WHERE series_id = $1 AND google_event_id IS NOT NULL LIMIT 1`,
        [session.series_id]
      );
      const seriesGoogleId = seriesRes.rows[0]?.google_event_id;
      // שמר על תדירות הסדרה (שבועי/דו-שבועי) ביצירה המחודשת בגוגל
      const intervalRes = await pool.query(
        `SELECT interval_weeks FROM sessions WHERE series_id = $1 ORDER BY start_time LIMIT 1`,
        [session.series_id]
      );
      const seriesInterval = intervalRes.rows[0]?.interval_weeks || 1;
      const therapistRes2 = await pool.query('SELECT name FROM therapists WHERE id = $1', [session.therapist_id]);
      // מצא את התאריך האחרון בסדרה
      const lastRes = await pool.query(
        `SELECT start_time FROM sessions WHERE series_id = $1 AND status = 'confirmed' ORDER BY start_time DESC LIMIT 1`,
        [session.series_id]
      );
      const lastOcc = lastRes.rows[0];
      const newGoogleId = await updateRecurringGoogleSeries({
        oldGoogleEventId: seriesGoogleId,
        newStartTime: futureRes.rows[0] ? futureRes.rows[0].start_time : newStart,
        newEndTime: new Date(new Date(futureRes.rows[0]?.start_time || newStart).getTime() + durationMs).toISOString(),
        repeatUntil: lastOcc ? new Date(lastOcc.start_time).toISOString().slice(0, 10) : null,
        therapistName: therapistRes2.rows[0]?.name,
        intervalWeeks: seriesInterval,
      });
      // עדכן google_event_id על הפגישה הראשונה בסדרה העתידית
      if (newGoogleId && futureRes.rows[0]) {
        await pool.query('UPDATE sessions SET google_event_id = $1 WHERE id = $2', [newGoogleId, futureRes.rows[0].id]);
      }

      return res.json({ updated: futureRes.rows.length });
    }

    if (!adminForce) {
      const conflict = await getConflict(session.therapist_id, newStart, newEnd, session.id);
      if (conflict) {
        return res.status(409).json({ error: formatConflictError(conflict) });
      }
    }

    // קיצור ברגע האחרון — שמור end_time מקורי לצורך חיוב
    const now = new Date();
    const sessionStart = new Date(newStart);
    const hoursUntil = (sessionStart - now) / (1000 * 60 * 60);
    const isLate = hoursUntil < LATE_CANCEL_HOURS && hoursUntil > -LATE_CANCEL_HOURS;
    const originalEnd = new Date(session.end_time);
    const newEndDate = new Date(newEnd);
    const isShorter = newEndDate < originalEnd;
    const keepOriginalEnd = isLate && isShorter && !session.original_end_time;
    const originalEndToStore = keepOriginalEnd ? session.end_time : session.original_end_time || null;

    const result = await pool.query(
      `UPDATE sessions
       SET start_time = $1, end_time = $2, notes = COALESCE($3, notes), original_end_time = $4
       WHERE id = $5
       RETURNING *`,
      [newStart, newEnd, notes, originalEndToStore, req.params.id]
    );
    const updated = result.rows[0];
    const therapistRes = await pool.query('SELECT name FROM therapists WHERE id = $1', [session.therapist_id]);
    // עדכן גוגל רק אם יש google_event_id ישיר על הפגישה (לא סדרה)
    if (updated.google_event_id) {
      upsertGoogleEvent({ ...updated, therapist_name: therapistRes.rows[0]?.name });
    }
    res.json(updated);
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

    const now = new Date();
    const sessionStart = new Date(session.start_time);
    const hoursUntil = (sessionStart - now) / (1000 * 60 * 60);
    const minutesSinceBooking = (now - new Date(session.created_at)) / (1000 * 60);

    // לא מחויב אם בוטל תוך שעה מרגע הזימון (גם אם פחות מ-24 שעות לפני)
    const isLateCancel = hoursUntil < LATE_CANCEL_HOURS && hoursUntil > 0 && minutesSinceBooking > 60;
    let newStatus = 'cancelled';

    // ביטול מחויב — פחות מ-24 שעות, ורק מנהל יכול לפטור
    if (isLateCancel && !(req.user.role === 'admin' && waive_charge)) {
      newStatus = 'cancelled_charged';
    }

    // ביטול פגישות עתידיות בסדרה (כולל הנוכחית)
    if (cancel_series && session.series_id) {
      await pool.query(
        `UPDATE sessions SET status = 'cancelled', cancelled_at = NOW()
         WHERE series_id = $1 AND start_time >= $2 AND status = 'confirmed'`,
        [session.series_id, session.start_time]
      );
      // מחק את האירוע החוזר כולו מגוגל
      const seriesRes = await pool.query(
        `SELECT google_event_id FROM sessions WHERE series_id = $1 AND google_event_id IS NOT NULL LIMIT 1`,
        [session.series_id]
      );
      const seriesGoogleId = seriesRes.rows[0]?.google_event_id;
      if (seriesGoogleId) deleteGoogleEvent(seriesGoogleId);
      return res.json({ message: 'הפגישות העתידיות בסדרה בוטלו', charged: false });
    }

    const result = await pool.query(
      `UPDATE sessions
       SET status = $1, cancelled_at = NOW(), cancellation_waived = $2
       WHERE id = $3
       RETURNING *`,
      [newStatus, req.user.role === 'admin' && waive_charge ? true : false, req.params.id]
    );

    // מחק/בטל מגוגל קאלנדר ברקע
    if (session.series_id) {
      const seriesRes = await pool.query(
        `SELECT google_event_id FROM sessions
         WHERE series_id = $1 AND google_event_id IS NOT NULL
         LIMIT 1`,
        [session.series_id]
      );
      const seriesGoogleId = seriesRes.rows[0]?.google_event_id;
      if (seriesGoogleId) cancelGoogleOccurrence(seriesGoogleId, session.start_time);
    } else if (session.google_event_id) {
      deleteGoogleEvent(session.google_event_id);
    }

    res.json({
      session: result.rows[0],
      charged: newStatus === 'cancelled_charged',
      message: newStatus === 'cancelled_charged'
        ? 'הפגישה בוטלה פחות מ-24 שעות מראש — תחויב'
        : 'הפגישה בוטלה ללא חיוב',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sessions/:id/waive — ביטול חיוב על פגישה מבוטלת (מנהל בלבד)
router.post('/:id/waive', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE sessions
       SET status = 'cancelled', cancellation_waived = true
       WHERE id = $1 AND status = 'cancelled_charged'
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
