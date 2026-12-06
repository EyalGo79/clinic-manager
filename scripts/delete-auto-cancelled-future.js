/**
 * מחיקה חד-פעמית של פגישות שבוטלו אוטומטית בעתיד ונתקעו (חוסמות מילוי לוח מחדש).
 *
 * רקע: לפני הוספת העמודה sessions.auto_cancelled, ביטול אוטומטי (קיצור/ביטול חוזה)
 * יצר רשומות status='cancelled' שאי אפשר להבחין בהן מביטול ידני. המגן ב-
 * materializeSlotSessions חסם יצירה מחדש שלהן. הסקריפט מוחק רשומות כאלה כדי
 * ש"מלא לוח" יוכל ליצור אותן מחדש נקי.
 *
 * ממוקד לפי מטפל (ברירת מחדל 3 = מרים), לפגישות עתידיות (start_time > now),
 * status='cancelled', ושבוטלו בתאריך נתון (--date YYYY-MM-DD, ברירת מחדל: היום).
 * הסינון לפי תאריך-הביטול מגן על ביטולים ידניים שבוצעו בתאריכים אחרים.
 * מוחק גם מגוגל (אם נותר google_event_id) ואז מה-DB.
 *
 * DRY RUN (ברירת מחדל):  node scripts/delete-auto-cancelled-future.js
 * מטפל אחר:              node scripts/delete-auto-cancelled-future.js --therapist 3
 * תאריך ביטול מפורש:     node scripts/delete-auto-cancelled-future.js --therapist 3 --date 2026-12-06
 * מחיקה בפועל:           node scripts/delete-auto-cancelled-future.js --therapist 3 --apply
 */
require('dotenv').config();
const pool = require('../src/config/db');
const { google } = require('googleapis');

const APPLY = process.argv.includes('--apply');
const tIdx = process.argv.indexOf('--therapist');
const THERAPIST_ID = tIdx !== -1 ? parseInt(process.argv[tIdx + 1], 10) : 3;
const dIdx = process.argv.indexOf('--date');
const CANCELLED_DATE = dIdx !== -1 ? process.argv[dIdx + 1] : new Date().toISOString().slice(0, 10);

const il = d => new Date(d).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });

async function getStoredOAuthClient() {
  const res = await pool.query(
    'SELECT refresh_token FROM admins WHERE refresh_token IS NOT NULL ORDER BY is_calendar_primary DESC LIMIT 1'
  );
  if (!res.rows[0]?.refresh_token) return null;
  const c = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_CALLBACK_URL_ADMIN
  );
  c.setCredentials({ refresh_token: res.rows[0].refresh_token });
  return c;
}

(async () => {
  const rows = (await pool.query(
    `SELECT id, start_time, google_event_id FROM sessions
     WHERE therapist_id = $1 AND status = 'cancelled' AND start_time > NOW()
       AND (cancelled_at AT TIME ZONE 'Asia/Jerusalem')::date = $2::date
     ORDER BY start_time`,
    [THERAPIST_ID, CANCELLED_DATE]
  )).rows;

  console.log(`therapist ${THERAPIST_ID}: ${rows.length} future cancelled sessions cancelled on ${CANCELLED_DATE}`);
  if (rows.length) {
    console.log(`  range ${il(rows[0].start_time)} .. ${il(rows[rows.length - 1].start_time)}`);
    console.log(`  with google_event_id: ${rows.filter(r => r.google_event_id).length}`);
  }
  if (!rows.length) { await pool.end(); return; }

  if (!APPLY) {
    console.log('\nDRY RUN — הוסף --apply כדי למחוק בפועל.');
    await pool.end();
    return;
  }

  // מחק מגוגל (best-effort) לפני מחיקת ה-DB.
  let cal = null;
  try {
    const oauth = await getStoredOAuthClient();
    if (oauth) cal = google.calendar({ version: 'v3', auth: oauth });
  } catch (e) { console.error('google auth failed:', e.message); }

  let calendarId = null;
  if (cal) {
    try {
      const list = await cal.calendarList.list();
      const primary = list.data.items?.find(c => c.primary);
      calendarId = primary?.id || 'primary';
    } catch { calendarId = 'primary'; }
  }

  let gDeleted = 0;
  if (cal && calendarId) {
    for (const r of rows) {
      if (!r.google_event_id) continue;
      try { await cal.events.delete({ calendarId, eventId: r.google_event_id }); gDeleted++; }
      catch (e) { /* כבר נמחק / לא קיים */ }
    }
  }

  const ids = rows.map(r => r.id);
  const del = await pool.query('DELETE FROM sessions WHERE id = ANY($1) RETURNING id', [ids]);
  console.log(`\nנמחקו ${del.rowCount} פגישות מה-DB, ${gDeleted} אירועים מגוגל.`);
  await pool.end();
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
