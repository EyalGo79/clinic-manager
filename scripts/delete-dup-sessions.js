/**
 * מחיקת פגישות כפולות שנוצרו בעקבות תיקון DST + סינק:
 * השורות 62231..62235 (18:55, שעון קיץ 2027) מיותרות — הגרסה הנכונה (17:55)
 * כבר קיימת כמופעים של האירוע החוזר m14acc0... בגוגל וב-DB.
 * 62236, 62237 (02/05 ו-09/05/2027 18:55, סדרה 03104204) — אותה בעיה; הגרסה הנכונה
 * ב-17:55 קיימת כפגישות בודדות 62279, 62288. לשתיהן אירוע גוגל בודד (לא האירוע החוזר).
 *
 * הסקריפט מוחק כל אחת מהן מגוגל קאלנדר לפי ה-google_event_id הייחודי שלה
 * (אירוע עצמאי, לא occurrence של הסדרה), ואז מוחק את השורה מה-DB.
 *
 * DRY RUN (ברירת מחדל):  node scripts/delete-dup-sessions.js
 * מחיקה בפועל:           node scripts/delete-dup-sessions.js --apply
 */
require('dotenv').config();
const pool = require('../src/config/db');
const { google } = require('googleapis');

const APPLY = process.argv.includes('--apply');
const DUP_IDS = [62231, 62232, 62233, 62234, 62235, 62236, 62237];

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

async function main() {
  console.log(APPLY ? '>>> APPLY MODE — מוחק מגוגל ומה-DB' : '>>> DRY RUN — לא מוחק כלום (הוסף --apply)');

  const ilWall = (d) => new Date(d).toLocaleString('en-GB', { timeZone: 'Asia/Jerusalem', hour12: false });
  const { rows } = await pool.query(
    'SELECT id, start_time, series_id, google_event_id FROM sessions WHERE id = ANY($1) ORDER BY id',
    [DUP_IDS]
  );

  if (rows.length === 0) {
    console.log('לא נמצאו שורות למחיקה (אולי כבר נמחקו).');
    await pool.end();
    return;
  }

  console.log(`\nיימחקו ${rows.length} פגישות כפולות:`);
  for (const r of rows) {
    console.log(`  session ${r.id}  ${ilWall(r.start_time)}  google: ${r.google_event_id}`);
  }

  if (!APPLY) {
    console.log('\nDRY RUN — לא בוצעו שינויים. הרץ שוב עם --apply.');
    await pool.end();
    return;
  }

  const oauth = await getStoredOAuthClient();
  if (!oauth) { console.error('אין refresh token — לא ניתן למחוק מגוגל.'); await pool.end(); process.exitCode = 1; return; }
  const cal = google.calendar({ version: 'v3', auth: oauth });
  const list = await cal.calendarList.list();
  const clinic = list.data.items.find(c => c.summary === 'קליניקה');
  if (!clinic) { console.error('לא נמצא קאלנדר "קליניקה".'); await pool.end(); process.exitCode = 1; return; }

  // שלב 1: מחיקה מגוגל לפי event_id הייחודי של כל שורה
  for (const r of rows) {
    if (!r.google_event_id) { console.log(`  session ${r.id}: אין google_event_id, מדלג על גוגל`); continue; }
    try {
      await cal.events.delete({ calendarId: clinic.id, eventId: r.google_event_id });
      console.log(`  ✔ גוגל: נמחק אירוע ${r.google_event_id} (session ${r.id})`);
    } catch (e) {
      const code = e.code || e.response?.status;
      if (code === 404 || code === 410) {
        console.log(`  - גוגל: אירוע ${r.google_event_id} כבר לא קיים (${code})`);
      } else {
        console.error(`  ✗ גוגל: כשל במחיקת ${r.google_event_id}: ${e.message}`);
      }
    }
  }

  // שלב 2: מחיקה מה-DB בטרנזקציה
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const del = await client.query('DELETE FROM sessions WHERE id = ANY($1)', [DUP_IDS]);
    await client.query('COMMIT');
    console.log(`\n✔ DB: נמחקו ${del.rowCount} שורות.`);
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('DB ROLLBACK:', e.message);
    process.exitCode = 1;
  } finally {
    client.release();
  }
  await pool.end();
}

main().catch(e => { console.error(e); process.exit(1); });
