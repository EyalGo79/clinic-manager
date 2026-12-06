// לוגיקה משותפת לסדרות פגישות חוזרות — כדי למנוע כפילות בין
// routes/sessions.js (הארכה ידנית) ו-routes/contracts.js + index.js (חידוש אוטומטי).
//
// הערת אזור זמן: כל קידום-שבוע עובר דרך addWeeksIsrael כדי לשמור על שעת-הקיר
// בישראל גם כשחל מעבר שעון קיץ/חורף בין מופעים.

const pool = require('../config/db');

const BUFFER_MINUTES = 15; // רבע שעה מינימום בין פגישות של מטפלים שונים
const SAME_THERAPIST_MIN_GAP_MINUTES = 90; // בין שני טיפולים של אותו מטפל באותו יום: 0 (צמוד) או ≥ 90 דק'

// הפרש (בדקות) בין UTC לשעון ישראל ב-instant נתון. חיובי = ישראל לפני UTC.
function israelOffsetMinutes(date) {
  const utc = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const il  = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' }));
  return Math.round((il - utc) / 60000);
}

// מקדם instant ב-N שבועות תוך שמירה על אותה שעת-קיר בישראל.
function addWeeksIsrael(date, weeks = 1) {
  const before = israelOffsetMinutes(date);
  const naive  = new Date(date.getTime() + weeks * 7 * 24 * 60 * 60 * 1000);
  const after  = israelOffsetMinutes(naive);
  return new Date(naive.getTime() - (after - before) * 60000);
}
// שבוע בודד — שמירה על קריאות קיימות.
function addWeekIsrael(date) {
  return addWeeksIsrael(date, 1);
}

// בדיקת חפיפה + בופר — מחזיר { type, conflict } או null.
// type: 'overlap_same' | 'overlap_other' | 'same_day_gap'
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
    const gap = otherEnd <= newStart ? newStart - otherEnd : otherStart - newEnd;
    if (gap < bufferMs) {
      return { type: 'overlap_other', conflict: other };
    }
  }

  // 3) פגישה אחרת של אותו מטפל באותו יום קלנדרי (Asia/Jerusalem) —
  //    הפער מותר רק אם הוא 0 (צמוד) או ≥ SAME_THERAPIST_MIN_GAP_MINUTES.
  const windowMs = 36 * 60 * 60 * 1000;
  const windowStart = new Date(newStart.getTime() - windowMs);
  const windowEnd   = new Date(newEnd.getTime()   + windowMs);
  const candidates = await pool.query(`
    SELECT id, start_time, end_time FROM sessions
    WHERE therapist_id = $1 AND status = 'confirmed' AND id != $2
      AND start_time >= $3 AND start_time <= $4
  `, [therapistId, excludeId || 0, windowStart, windowEnd]);

  const ilDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  const newDay = ilDay(newStart);

  for (const row of candidates.rows) {
    if (ilDay(row.start_time) !== newDay) continue;
    const exStart = new Date(row.start_time);
    const exEnd   = new Date(row.end_time);
    let gapMs = null;
    if (exEnd <= newStart) gapMs = newStart - exEnd;
    else if (exStart >= newEnd) gapMs = exStart - newEnd;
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

// מנרמל repeat_until ("YYYY-MM-DD" או ISO) לתאריך סוף-יום בשעון ישראל.
function parseRepeatUntil(repeat_until) {
  return new Date(
    repeat_until.length === 10 ? `${repeat_until}T23:59:59+03:00` : repeat_until
  );
}

// מייצר רשימת מופעים טהורה מהעוגן (לא כולל) ועד untilDate (כולל), לפי התדירות.
// anchorStart = המופע האחרון הקיים; המופע הראשון שנוצר הוא anchorStart + intervalWeeks.
function generateOccurrences({ anchorStart, durationMs, intervalWeeks, untilDate }) {
  const occurrences = [];
  let cur = addWeeksIsrael(new Date(anchorStart), intervalWeeks);
  while (cur <= untilDate) {
    occurrences.push({ start: new Date(cur), end: new Date(cur.getTime() + durationMs) });
    cur = addWeeksIsrael(cur, intervalWeeks);
  }
  return occurrences;
}

// שגיאה שמבדילה קונפליקט בהארכה (mode:'abort') — נתפסת ומתורגמת ל-409 ב-route.
class SeriesConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SeriesConflictError';
    this.isSeriesConflict = true;
  }
}

// מאריך סדרה קיימת עד untilDate: מייצר את המופעים החסרים, מכניס אותם עם
// אותו series_id/interval_weeks, ובונה מחדש את אירוע גוגל עם UNTIL החדש.
//
// mode: 'abort' — קונפליקט זורק SeriesConflictError (הארכה ידנית אינטראקטיבית).
//       'skip'  — קונפליקט מדלג על המופע ואוסף (חידוש אוטומטי לילי — לא מפיל ריצה).
// force: true   — דילוג על בדיקת קונפליקט לחלוטין (admin force).
//
// idempotent: no-op אם המופע האחרון כבר ≥ untilDate, ומגן NOT EXISTS על
// series_id+start_time מונע כפילות אם ריצה קודמת נקטעה.
//
// מחזיר { created, skipped }.
async function extendSeriesToDate({ seriesId, therapistId, untilDate, mode = 'skip', force = false }) {
  const { createRecurringGoogleEvent, updateRecurringGoogleSeries } = require('../routes/calendar');

  // המופע האחרון בסדרה (post-shift, אם היה עדכון שעות קודם לכן)
  const lastRes = await pool.query(
    `SELECT start_time, end_time FROM sessions
     WHERE series_id = $1 AND status = 'confirmed'
     ORDER BY start_time DESC LIMIT 1`,
    [seriesId]
  );
  const last = lastRes.rows[0];
  if (!last) return { created: 0, skipped: 0 };

  const lastStart = new Date(last.start_time);
  const durationMs = new Date(last.end_time) - lastStart;

  // idempotent — אין מה להאריך
  if (lastStart >= untilDate) return { created: 0, skipped: 0 };

  const intervalRes = await pool.query(
    `SELECT interval_weeks FROM sessions WHERE series_id = $1 ORDER BY start_time LIMIT 1`,
    [seriesId]
  );
  const intervalWeeks = intervalRes.rows[0]?.interval_weeks || 1;

  const occurrences = generateOccurrences({ anchorStart: lastStart, durationMs, intervalWeeks, untilDate });
  if (occurrences.length === 0) return { created: 0, skipped: 0 };

  let created = 0;
  let skipped = 0;
  const insertedStarts = [];
  for (const occ of occurrences) {
    if (!force) {
      const conflict = await getConflict(therapistId, occ.start, occ.end);
      if (conflict) {
        if (mode === 'abort') {
          const occDate = occ.start.toLocaleDateString('he-IL', {
            timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'long',
          });
          throw new SeriesConflictError(`קונפליקט בתאריך ${occDate}: ${formatConflictError(conflict)}`);
        }
        skipped++;
        continue;
      }
    }
    // מגן idempotency — אל תיצור מופע שכבר קיים (ריצה חלקית קודמת)
    const ins = await pool.query(
      `INSERT INTO sessions (therapist_id, start_time, end_time, series_id, interval_weeks)
       SELECT $1, $2, $3, $4, $5
       WHERE NOT EXISTS (
         SELECT 1 FROM sessions WHERE series_id = $4 AND start_time = $2
       )`,
      [therapistId, occ.start, occ.end, seriesId, intervalWeeks]
    );
    if (ins.rowCount > 0) {
      created++;
      insertedStarts.push(occ.start);
    }
  }

  // עדכן את אירוע גוגל כך שיסתיים בתאריך הסופי החדש.
  // updateRecurringGoogleSeries מסיים את הסדרה הישנה ויוצר חדשה; לכן נעגן אותה
  // על המופע הראשון בסדרה (שמחזיק את ה-google_event_id) ונעדכן את ה-google_event_id עליו.
  if (created > 0) {
    const firstRes = await pool.query(
      `SELECT id, start_time, end_time, google_event_id FROM sessions
       WHERE series_id = $1 AND status = 'confirmed'
       ORDER BY start_time LIMIT 1`,
      [seriesId]
    );
    const first = firstRes.rows[0];
    const newLastRes = await pool.query(
      `SELECT start_time FROM sessions
       WHERE series_id = $1 AND status = 'confirmed'
       ORDER BY start_time DESC LIMIT 1`,
      [seriesId]
    );
    const newLastStart = new Date(newLastRes.rows[0].start_time);
    const therapistRes = await pool.query('SELECT name FROM therapists WHERE id = $1', [therapistId]);
    const repeatUntilStr = newLastStart.toISOString().slice(0, 10);

    let newGoogleId;
    if (first && first.google_event_id) {
      newGoogleId = await updateRecurringGoogleSeries({
        oldGoogleEventId: first.google_event_id,
        newStartTime: new Date(first.start_time).toISOString(),
        newEndTime: new Date(first.end_time).toISOString(),
        repeatUntil: repeatUntilStr,
        therapistName: therapistRes.rows[0]?.name,
        intervalWeeks,
      });
    } else if (first) {
      // סדרה ללא אירוע גוגל קודם — צור חדש
      newGoogleId = await createRecurringGoogleEvent({
        therapist_name: therapistRes.rows[0]?.name,
        start_time: new Date(first.start_time),
        end_time: new Date(first.end_time),
        repeat_until: repeatUntilStr,
        interval_weeks: intervalWeeks,
      });
    }
    if (newGoogleId && first) {
      await pool.query('UPDATE sessions SET google_event_id = $1 WHERE id = $2', [newGoogleId, first.id]);
    }
  }

  return { created, skipped };
}

module.exports = {
  BUFFER_MINUTES,
  SAME_THERAPIST_MIN_GAP_MINUTES,
  israelOffsetMinutes,
  addWeeksIsrael,
  addWeekIsrael,
  getConflict,
  formatConflictError,
  parseRepeatUntil,
  generateOccurrences,
  extendSeriesToDate,
  SeriesConflictError,
};
