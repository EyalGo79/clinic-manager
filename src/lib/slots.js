// ייצור פגישות קונקרטיות מהססיות השבועיות (therapist_slots).
//
// במערכת יש "ססיות" — שעות שבועיות קבועות (therapist_slots) וחוזים (slot_contracts) —
// אבל שום דבר לא ממיר אותן לפגישות (sessions) ביומן. המודול הזה עושה בדיוק את זה:
// לוקח יום-בשבוע + שעת-TIME וממיר לפגישות UTC קונקרטיות, נכון-DST, עד תאריך יעד.
//
// הערת אזור זמן: sessions.start_time/end_time הן TIMESTAMP ללא tz, אבל מאחסנות UTC
// (node-pg כותב Date כ-UTC). therapist_slots.start_time/end_time הן TIME (שעת-יום בלבד),
// ו-day_of_week הוא 0=ראשון..6=שבת (תואם EXTRACT(DOW)).

const pool = require('../config/db');
const { addWeeksIsrael, israelOffsetMinutes, getConflict, formatConflictError } = require('./recurring');

// שגיאת קונפליקט בייצור אינטראקטיבי (mode:'abort') — נתפסת ומתורגמת ל-409 ב-route.
class SlotConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SlotConflictError';
    this.isSlotConflict = true;
  }
}

// היום-בשבוע (0=ראשון) של instant נתון בשעון ישראל.
function israelWeekday(date) {
  // en-US weekday קצר → מיפוי ל-0..6
  const wd = new Date(date).toLocaleDateString('en-US', { timeZone: 'Asia/Jerusalem', weekday: 'short' });
  return { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[wd];
}

// "HH:MM:SS" → מילישניות מתחילת היום.
function timeToMs(timeStr) {
  const [h, m, s] = timeStr.split(':').map(Number);
  return ((h * 60 + m) * 60 + (s || 0)) * 1000;
}

// תאריך קלנדרי (YYYY-MM-DD) של instant בשעון ישראל.
function israelDateStr(date) {
  return new Date(date).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
}

// בונה instant UTC מתאריך (YYYY-MM-DD) + שעת-קיר ישראלית (HH:MM:SS).
// דגימת ה-offset בתאריך היעד היא מה שמשמר את שעת-הקיר מעבר לגבול שעון קיץ/חורף.
function slotStartInstant(dateStr, timeStr) {
  const naive = new Date(`${dateStr}T${timeStr}Z`); // מפרשים את שעת-הקיר כאילו UTC
  const offsetMin = israelOffsetMinutes(naive);
  return new Date(naive.getTime() - offsetMin * 60000);
}

// end-of-day בשעון ישראל מתאריך DATE/ISO.
function endOfDayIsrael(dateLike) {
  const d10 = new Date(dateLike).toISOString().slice(0, 10);
  return slotStartInstant(d10, '23:59:59'); // נכון גם בשעון חורף (+02:00)
}

// קובע את תאריך היעד לייצור עבור ססיה נתונה, לפי כלל ההחלטות:
//   1) slot.end_date קיים → עד שם (עצירה מוחלטת, גם אם החוזה מתחדש).
//   2) אחרת חוזה פעיל: auto_renew=true → end_date + duration_months (אופק כפול);
//                       אחרת → end_date.
//   3) אין חוזה → null (דילוג).
async function resolveUntilDate(therapistId, slot) {
  if (slot.end_date) return endOfDayIsrael(slot.end_date);

  const c = await pool.query(
    `SELECT end_date, duration_months, auto_renew
     FROM slot_contracts
     WHERE therapist_id = $1 AND end_date >= CURRENT_DATE
     ORDER BY end_date DESC LIMIT 1`,
    [therapistId]
  );
  const contract = c.rows[0];
  if (!contract) return null;

  if (contract.auto_renew) {
    const horizon = await pool.query(
      "SELECT ($1::date + ($2 * interval '1 month'))::date AS d",
      [contract.end_date, contract.duration_months]
    ).then(r => r.rows[0].d);
    return endOfDayIsrael(horizon);
  }
  return endOfDayIsrael(contract.end_date);
}

// שולף את הססיות הפעילות לייצור (כולן, או רק אחת לפי slotId).
async function activeSlots(therapistId, slotId) {
  const params = [therapistId];
  let sql = `SELECT id, day_of_week, start_time, end_time, end_date
             FROM therapist_slots WHERE therapist_id = $1 AND active = true`;
  if (slotId) { params.push(slotId); sql += ` AND id = $2`; }
  sql += ` ORDER BY day_of_week, start_time`;
  const r = await pool.query(sql, params);
  return r.rows;
}

// נקודת ההתחלה לייצור עבור ססיה: אחרי הפגישה האחרונה של אותו מטפל באותו
// יום-בשבוע ושעה (confirmed או cancelled_charged), ולא לפני "עכשיו".
// כך re-run הוא idempotent ואין נגיעה בעבר.
async function resolveFromDate(therapistId, slot) {
  const now = new Date();
  const r = await pool.query(
    `SELECT MAX(start_time) AS last
     FROM sessions
     WHERE therapist_id = $1
       AND status IN ('confirmed','cancelled_charged')
       AND EXTRACT(DOW FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $2
       AND (start_time AT TIME ZONE 'Asia/Jerusalem')::time = $3::time`,
    [therapistId, slot.day_of_week, slot.start_time]
  );
  const last = r.rows[0]?.last ? new Date(r.rows[0].last) : null;
  // אם יש פגישה אחרונה — מתחילים שבוע אחריה; אחרת מ"עכשיו".
  if (last && last > now) return last;
  return now;
}

// מייצר את מועדי הפגישות לססיה בטווח (fromDate, untilDate].
// המועד הראשון הוא ההתאמה הראשונה ל-day_of_week *אחרי* fromDate (לא כולל אותו תאריך),
// בשעת-הקיר של הססיה בישראל; ואז צעד שבועי נכון-DST.
function occurrencesForSlot(slot, fromDate, untilDate) {
  const durationMs = timeToMs(slot.end_time) - timeToMs(slot.start_time);
  // מצא תאריך קלנדרי מתאים ראשון מ-fromDate והלאה
  let dayStr = israelDateStr(fromDate);
  let start = slotStartInstant(dayStr, slot.start_time);
  // התקדם יום-יום עד ל-day_of_week הנכון
  let guard = 0;
  while (israelWeekday(start) !== slot.day_of_week && guard < 8) {
    const next = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    dayStr = israelDateStr(next);
    start = slotStartInstant(dayStr, slot.start_time);
    guard++;
  }
  // חייב להיות *אחרי* fromDate (לא לייצר מחדש את הפגישה האחרונה עצמה)
  while (start <= fromDate) start = addWeeksIsrael(start, 1);

  const occ = [];
  let cur = start;
  while (cur <= untilDate) {
    occ.push({ start: new Date(cur), end: new Date(cur.getTime() + durationMs) });
    cur = addWeeksIsrael(cur, 1);
  }
  return occ;
}

// מייצר פגישות מהססיות השבועיות עד תאריך היעד.
// mode: 'skip' (לילי/מילוי — מדלג על קונפליקטים) | 'abort' (אינטראקטיבי — זורק).
// force: דילוג על בדיקת קונפליקט לחלוטין.
// מחזיר { created, skipped, perSlot: [{ slotId, created, skipped, until }] }.
async function materializeSlotSessions({ therapistId, slotId = null, untilDate = null, fromDate = null, mode = 'skip', force = false }) {
  const { upsertGoogleEvent } = require('../routes/calendar');
  const therapistRes = await pool.query('SELECT name FROM therapists WHERE id = $1', [therapistId]);
  const therapistName = therapistRes.rows[0]?.name;

  const slots = await activeSlots(therapistId, slotId);
  let created = 0;
  let skipped = 0;
  const perSlot = [];
  const toSync = []; // פגישות שנוצרו/חודשו — יסונכרנו לגוגל ברקע אחרי התגובה

  for (const slot of slots) {
    // תאריך יעד: מהפרמטר אם סופק, אחרת לפי כלל ההחלטות; וממזערים מול slot.end_date.
    let until = untilDate || await resolveUntilDate(therapistId, slot);
    if (until && slot.end_date) {
      const slotEnd = endOfDayIsrael(slot.end_date);
      if (slotEnd < until) until = slotEnd;
    }
    if (!until) {
      console.warn(`materializeSlotSessions: therapist ${therapistId} slot ${slot.id} — no end_date and no active contract; skipping`);
      perSlot.push({ slotId: slot.id, created: 0, skipped: 0, until: null });
      continue;
    }

    const from = fromDate || await resolveFromDate(therapistId, slot);
    const occ = occurrencesForSlot(slot, from, until);

    let slotCreated = 0;
    let slotSkipped = 0;
    for (const o of occ) {
      if (!force) {
        const conflict = await getConflict(therapistId, o.start, o.end);
        if (conflict) {
          if (mode === 'abort') {
            const occDate = o.start.toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem', weekday: 'long', day: 'numeric', month: 'long' });
            throw new SlotConflictError(`קונפליקט בתאריך ${occDate}: ${formatConflictError(conflict)}`);
          }
          slotSkipped++;
          continue;
        }
      }
      // רשומת ביטול אוטומטי קיימת באותו זמן? החזר אותה ל-confirmed (ושמר על הרשומה),
      // כדי להימנע מכפילות ומהתנגשות UNIQUE של google_event_id.
      const revived = await pool.query(
        `UPDATE sessions
         SET status = 'confirmed', end_time = $3, auto_cancelled = false,
             cancelled_at = NULL, google_event_id = NULL, slot_id = $4
         WHERE therapist_id = $1 AND start_time = $2
           AND status = 'cancelled' AND auto_cancelled = true
         RETURNING *`,
        [therapistId, o.start, o.end, slot.id]
      );
      let row = revived.rows[0];

      if (!row) {
        // אין רשומה לשחזר — צור חדשה, אלא אם כבר קיימת פגישה "חיה" או ביטול ידני.
        const ins = await pool.query(
          `INSERT INTO sessions (therapist_id, start_time, end_time, series_id, interval_weeks, slot_id)
           SELECT $1, $2, $3, NULL, 1, $4
           WHERE NOT EXISTS (
             SELECT 1 FROM sessions
             WHERE therapist_id = $1 AND start_time = $2
               AND (status IN ('confirmed','cancelled_charged')
                    OR (status = 'cancelled' AND auto_cancelled = false))
           )
           RETURNING *`,
          [therapistId, o.start, o.end, slot.id]
        );
        row = ins.rows[0];
      }

      if (row) {
        slotCreated++;
        toSync.push(row); // סנכרון לגוגל ברקע בסוף (לא חוסם את תגובת ה-HTTP)
      } else {
        slotSkipped++;
      }
    }
    created += slotCreated;
    skipped += slotSkipped;
    perSlot.push({ slotId: slot.id, created: slotCreated, skipped: slotSkipped, until: until.toISOString().slice(0, 10) });
  }

  // סנכרון לגוגל ברקע — לא חוסם את תגובת ה-HTTP (שתחזור מיד אחרי כתיבת ה-DB).
  // ברצף + השהיה קצרה בין קריאות כדי להימנע מ-429 בייצור מרובה.
  if (toSync.length > 0) {
    (async () => {
      for (const row of toSync) {
        try {
          await upsertGoogleEvent({ ...row, therapist_name: therapistName });
        } catch (e) {
          console.error('materializeSlotSessions google sync error:', e.message);
        }
        await new Promise(r => setTimeout(r, 120));
      }
      console.log(`materializeSlotSessions: synced ${toSync.length} sessions to Google for therapist ${therapistId}`);
    })();
  }

  return { created, skipped, perSlot };
}

// מבטל (status='cancelled', auto_cancelled=true) פגישות confirmed עתידיות *שנוצרו מססיות*
// (slot_id מוגדר) שמעבר ל-afterDate, ומוחק אותן מגוגל. משמש בקיצור/ביטול חוזה או ססיה.
// פגישות חד-פעמיות וסדרות שנקבעו ידנית לא נוגעים בהן.
// slotId — אופציונלי: רק פגישות של ססיה מסוימת.
// מנקה את google_event_id כדי שלא תהיה התנגשות UNIQUE אם הפגישה תחודש בעתיד.
// מחזיר מספר הפגישות שבוטלו.
async function cancelSessionsAfter(therapistId, afterDate, slotId = null) {
  const { deleteGoogleEvent } = require('../routes/calendar');
  const where = `therapist_id = $1 AND status = 'confirmed' AND start_time > $2
                 AND slot_id IS NOT NULL AND ($3::int IS NULL OR slot_id = $3)`;
  const params = [therapistId, afterDate, slotId];
  // שלב 1: מחק מגוגל ברקע (לפני איפוס google_event_id).
  const toCancel = await pool.query(`SELECT id, google_event_id FROM sessions WHERE ${where}`, params);
  for (const s of toCancel.rows) {
    if (s.google_event_id) deleteGoogleEvent(s.google_event_id);
  }
  // שלב 2: בטל במסד ואפס google_event_id (למניעת התנגשות UNIQUE בחידוש עתידי).
  const cancelled = await pool.query(
    `UPDATE sessions
     SET status = 'cancelled', cancelled_at = NOW(), auto_cancelled = true,
         google_event_id = NULL
     WHERE ${where}`,
    params
  );
  return cancelled.rowCount;
}

module.exports = {
  SlotConflictError,
  israelWeekday,
  timeToMs,
  slotStartInstant,
  endOfDayIsrael,
  resolveUntilDate,
  occurrencesForSlot,
  materializeSlotSessions,
  cancelSessionsAfter,
};
