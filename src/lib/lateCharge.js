// כללי חיוב על ביטול/שינוי מאוחר של פגישה.
//
// ביטול או שינוי (הזזה/קיצור) פחות מ-LATE_CANCEL_HOURS לפני תחילת הפגישה — מחויב,
// אלא אם הפגישה נקבעה לפני פחות מ-FREE_GRACE_MINUTES (חלון חרטה).
//
// שינוי מאוחר: הזמן המקורי שהתפנה (החלק שלא מכוסה ע"י הזמן החדש) נשמר כרשומת
// חיוב נפרדת — status='cancelled_charged', late_change_charge=true. כך:
//   * החישוב בחיוב (כולל ססיות קבועות) עובד כרגיל, כי cancelled_charged כבר נספר;
//   * המנהל יכול לבטל את החיוב הנוסף בלבד (כפתור "בטל חיוב") בלי לגעת בפגישה עצמה.
// דוגמה: 10:00–11:00 הוזזה ל-10:30–11:30 → פגישה 10:30–11:30 + חיוב 10:00–10:30 = 1.5 ש'.

const LATE_CANCEL_HOURS = 24;
const FREE_GRACE_MINUTES = 60;
const LATE_CHANGE_NOTE = 'חיוב על שינוי מאוחר';

// האם ביטול/שינוי של הפגישה עכשיו הוא "מאוחר" (מחויב)?
// פגישה שכבר התחילה אינה נחשבת כאן — את המקרה הזה חוסמים בנפרד למטפלים.
function isLateChange(session, now = new Date()) {
  const hoursUntil = (new Date(session.start_time) - now) / 3600000;
  const minutesSinceBooking = (now - new Date(session.created_at)) / 60000;
  return hoursUntil < LATE_CANCEL_HOURS && hoursUntil > 0 && minutesSinceBooking > FREE_GRACE_MINUTES;
}

function hasStarted(session, now = new Date()) {
  return new Date(session.start_time) <= now;
}

// החלקים של [aStart,aEnd) שאינם מכוסים ע"י [bStart,bEnd). מחזיר 0–2 מקטעים.
function uncoveredIntervals(aStart, aEnd, bStart, bEnd) {
  const a0 = +new Date(aStart), a1 = +new Date(aEnd);
  const b0 = +new Date(bStart), b1 = +new Date(bEnd);
  if (b1 <= a0 || b0 >= a1) return [{ start: new Date(a0), end: new Date(a1) }]; // אין חפיפה
  const out = [];
  if (b0 > a0) out.push({ start: new Date(a0), end: new Date(b0) });
  if (b1 < a1) out.push({ start: new Date(b1), end: new Date(a1) });
  return out;
}

// מחיל את כלל השינוי המאוחר על פגישה שזמניה משתנים ל-[newStart,newEnd).
// db — pool או client בתוך טרנזקציה.
// מחזיר { originalEnd, chargedMinutes }: originalEnd הוא הערך לשמירה ב-original_end_time.
//
// original_end_time הוא המנגנון הישן ("קיצור מאוחר" על אותה רשומה). אם קיים — זה חיוב
// שכבר נצבר; בשינוי זמנים ממירים אותו לרשומת חיוב נפרדת כדי שהחישוב יישאר נכון.
async function applyLateChange(db, session, newStart, newEnd, { waive = false, now = new Date() } = {}) {
  const timesChanged =
    +new Date(session.start_time) !== +new Date(newStart) ||
    +new Date(session.end_time) !== +new Date(newEnd);
  if (!timesChanged) return { originalEnd: session.original_end_time || null, chargedMinutes: 0 };

  const legacyCharge = !!session.original_end_time;
  if (waive || !(legacyCharge || isLateChange(session, now))) {
    return { originalEnd: null, chargedMinutes: 0 };
  }

  const billedEnd = session.original_end_time || session.end_time;
  const parts = uncoveredIntervals(session.start_time, billedEnd, newStart, newEnd);
  let chargedMinutes = 0;
  for (const p of parts) {
    await db.query(
      `INSERT INTO sessions
         (therapist_id, start_time, end_time, status, cancelled_at, notes, late_change_charge, interval_weeks)
       VALUES ($1, $2, $3, 'cancelled_charged', NOW(), $4, true, 1)`,
      [session.therapist_id, p.start, p.end, LATE_CHANGE_NOTE]
    );
    chargedMinutes += Math.round((p.end - p.start) / 60000);
  }
  return { originalEnd: null, chargedMinutes };
}

module.exports = {
  LATE_CANCEL_HOURS,
  FREE_GRACE_MINUTES,
  isLateChange,
  hasStarted,
  uncoveredIntervals,
  applyLateChange,
};
