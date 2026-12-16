/**
 * ניקוי חד-פעמי של אירועים כפולים בגוגל עבור פגישות בסדרה.
 *
 * רקע: סדרה מיוצגת בגוגל ע"י אירוע חוזר אחד (google_event_id שמור על המופע הראשון).
 * כפתור "דחוף לגוגל" דחף בטעות גם את שאר המופעים כאירועים בודדים, כך שכל מופע הופיע
 * פעמיים ביומן, ולסדרה נצברו google_event_id רבים (מה שגרם לביטולים לפגוע באירוע הלא נכון).
 *
 * שלב 1 — לכל סדרה שיש לפגישות שלה google_event_id:
 *   * יש לסדרה אירוע חוזר → הוא נשמר; אירועים בודדים של הסדרה הם כפילויות ונמחקים.
 *   * אין לסדרה אירוע חוזר (רק אירועים בודדים) → הם העותק היחיד שלה, ולכן לא נמחקים סתם:
 *       - אם כל הפגישות המאושרות על אותו דפוס שבועי → מוחלפים באירוע חוזר אחד
 *         (המבנה שהאפליקציה מצפה לו), כולל ביטול המופעים שבוטלו.
 *       - אחרת (מופע שהוזז ידנית) → האירועים של פגישות מאושרות נשארים, הסדרה מדווחת.
 *   * אירוע של פגישה מבוטלת / אירוע שכבר לא קיים → נמחק / ה-id מתאפס.
 * שלב 2 — מופעים עתידיים של אירועים חוזרים שאין מאחוריהם פגישה מאושרת בסדרה → מבוטלים.
 *
 * יש להריץ אחרי הפריסה (המיגרציות צריכות לרוץ קודם).
 * DRY RUN (ברירת מחדל): node scripts/cleanup-series-google-duplicates.js
 * ביצוע בפועל:          node scripts/cleanup-series-google-duplicates.js --apply
 */
process.env.TZ = 'UTC';
require('dotenv').config();
const pool = require('../src/config/db');
const { getCalendarContext, pushSeriesToGoogle } = require('../src/routes/calendar');
const { addWeeksIsrael } = require('../src/lib/recurring');

const APPLY = process.argv.includes('--apply');
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const il = d => new Date(d).toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// האם כל הפגישות המאושרות בסדרה על אותו דפוס (תדירות, שעת-קיר ומשך) כמו הראשונה
function onWeeklyGrid(confirmed, intervalWeeks) {
  const first = new Date(confirmed[0].start_time);
  const dur = new Date(confirmed[0].end_time) - first;
  return confirmed.every(x => {
    const t = new Date(x.start_time);
    const weeks = Math.round((t - first) / WEEK_MS);
    return weeks % intervalWeeks === 0
      && +addWeeksIsrael(first, weeks) === +t
      && new Date(x.end_time) - t === dur;
  });
}

(async () => {
  try {
    const col = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name = 'sessions' AND column_name = 'late_change_charge'"
    );
    if (APPLY && !col.rows.length) throw new Error('המיגרציות עוד לא רצו — יש לפרוס את הגרסה החדשה ולהריץ שוב');

    const ctx = await getCalendarContext();
    if (!ctx) throw new Error('אין חיבור לגוגל או שלא נמצא קאלנדר "קליניקה"');
    const { cal, calendarId } = ctx;

    const rows = (await pool.query(
      `SELECT s.id, s.series_id, s.start_time, s.status, s.google_event_id, t.name AS therapist_name
       FROM sessions s LEFT JOIN therapists t ON t.id = s.therapist_id
       WHERE s.series_id IS NOT NULL AND s.google_event_id IS NOT NULL
       ORDER BY s.series_id, s.start_time`
    )).rows;
    console.log(`${APPLY ? 'APPLY' : 'DRY RUN'} — ${rows.length} פגישות בסדרות עם google_event_id\n`);

    // סיווג כל google_event_id: 'anchor' (חוזר) | 'single' (בודד) | 'gone' (לא קיים)
    const anchorKinds = new Map();
    for (const r of rows) {
      let kind;
      try {
        const ev = await cal.events.get({ calendarId, eventId: r.google_event_id });
        if (ev.data.status === 'cancelled') kind = 'gone';
        else kind = (ev.data.recurrence || []).length ? 'anchor' : 'single';
      } catch (e) {
        if ([404, 410].includes(e.code)) kind = 'gone';
        else throw e;
      }
      anchorKinds.set(r.id, kind);
      await sleep(120);
    }

    const removeEvent = async (r) => {
      if (APPLY) {
        if (anchorKinds.get(r.id) !== 'gone') {
          try {
            await cal.events.delete({ calendarId, eventId: r.google_event_id });
          } catch (e) {
            if (![404, 410].includes(e.code)) throw e;
          }
          await sleep(120);
        }
        await pool.query('UPDATE sessions SET google_event_id = NULL WHERE id = $1', [r.id]);
      }
    };

    const seriesIds = [...new Set(rows.map(r => r.series_id))];
    const stats = { kept: 0, dupes: 0, gone: 0, converted: 0, leftAsSingles: 0, staleSingles: 0 };
    const irregular = [];

    console.log('── שלב 1: אירועים של פגישות בסדרה ──');
    for (const sid of seriesIds) {
      const sRows = rows.filter(r => r.series_id === sid);
      const name = sRows[0].therapist_name || '';
      const hasAnchor = sRows.some(r => anchorKinds.get(r.id) === 'anchor');

      if (hasAnchor) {
        for (const r of sRows) {
          const kind = anchorKinds.get(r.id);
          const label = `#${r.id} ${name} ${il(r.start_time)} (${r.status})`;
          if (kind === 'anchor') { stats.kept++; console.log(`  שומר   אירוע חוזר    ${label}`); continue; }
          if (kind === 'single') { stats.dupes++; console.log(`  מוחק   כפילות בודדת  ${label}`); }
          else { stats.gone++; console.log(`  מאפס   אירוע לא קיים ${label}`); }
          await removeEvent(r);
        }
        continue;
      }

      // אין אירוע חוזר — האירועים הבודדים הם העותק היחיד של הסדרה בגוגל
      const all = (await pool.query(
        `SELECT id, start_time, end_time, status, interval_weeks FROM sessions
         WHERE series_id = $1 ORDER BY start_time`,
        [sid]
      )).rows;
      const confirmed = all.filter(x => x.status === 'confirmed');
      const interval = all[0]?.interval_weeks || 1;

      if (confirmed.length && onWeeklyGrid(confirmed, interval)) {
        stats.converted++;
        console.log(`  ממיר   סדרה ${sid.slice(0, 8)} ${name} (${confirmed.length} מאושרות, ${il(confirmed[0].start_time)} → ${il(confirmed[confirmed.length - 1].start_time)}) לאירוע חוזר אחד`);
        for (const r of sRows) await removeEvent(r);
        if (APPLY) {
          const ok = await pushSeriesToGoogle(sid);
          if (!ok) console.error(`  ✗ יצירת אירוע חוזר לסדרה ${sid.slice(0, 8)} נכשלה — לחץ "דחוף לגוגל" ובדוק`);
        }
        continue;
      }

      // לא על דפוס קבוע (או אין מאושרות) — שומרים את אירועי הפגישות המאושרות, מנקים את השאר
      for (const r of sRows) {
        const kind = anchorKinds.get(r.id);
        const label = `#${r.id} ${name} ${il(r.start_time)} (${r.status})`;
        if (kind === 'single' && r.status === 'confirmed') { stats.leftAsSingles++; continue; }
        if (kind === 'single') { stats.staleSingles++; console.log(`  מוחק   אירוע של פגישה מבוטלת ${label}`); }
        else { stats.gone++; console.log(`  מאפס   אירוע לא קיים ${label}`); }
        await removeEvent(r);
      }
      if (confirmed.length) irregular.push(`${sid.slice(0, 8)} ${name} (${confirmed.length} מאושרות)`);
    }

    console.log(`\nסיכום שלב 1: נשמרו ${stats.kept} אירועים חוזרים; ${stats.dupes} כפילויות ו-${stats.staleSingles} אירועים של פגישות מבוטלות ${APPLY ? 'נמחקו' : 'יימחקו'}; ` +
      `${stats.gone} מזהים לא קיימים ${APPLY ? 'אופסו' : 'יאופסו'}; ${stats.converted} סדרות ${APPLY ? 'הומרו' : 'יומרו'} לאירוע חוזר.`);
    if (irregular.length) {
      console.log(`${irregular.length} סדרות לא על דפוס שבועי קבוע — האירועים הבודדים שלהן (${stats.leftAsSingles}) נשארו כמו שהם:`);
      for (const x of irregular) console.log(`  ${x}`);
    }

    // ── שלב 2: מופעים עתידיים של אירועים חוזרים שאין מאחוריהם פגישה מאושרת בסדרה ──
    // ה-DB הוא מקור האמת. מופע בגוגל בלי פגישה מאושרת באותה סדרה ובאותו זמן — מבוטל
    // (למשל: מופעי הסדרה הוחלפו בפגישות בודדות, ולכן הופיעו ביומן פעמיים).
    // פגישה מאושרת בסדרה שאין לה מופע בגוגל — מדווחת בלבד (בדרך כלל מופע שהוזז ידנית).
    console.log('\n── שלב 2: מופעים עתידיים בגוגל מול ה-DB ──');
    const now = new Date();
    let toCancel = 0;
    const missing = [];
    for (const r of rows) {
      if (anchorKinds.get(r.id) !== 'anchor') continue;
      const seriesRows = (await pool.query(
        `SELECT id, start_time, status FROM sessions WHERE series_id = $1`,
        [r.series_id]
      )).rows;
      // אם יש כמה רשומות באותו זמן (למשל מבוטלת + מאושרת) — המאושרת קובעת
      const byTime = new Map();
      for (const x of seriesRows) {
        const k = +new Date(x.start_time);
        if (!byTime.has(k) || x.status === 'confirmed') byTime.set(k, x);
      }

      const instances = [];
      let pageToken;
      do {
        const resp = await cal.events.instances({
          calendarId, eventId: r.google_event_id, timeMin: now.toISOString(), maxResults: 2500, pageToken,
        });
        instances.push(...(resp.data.items || []));
        pageToken = resp.data.nextPageToken;
        await sleep(120);
      } while (pageToken);

      const seen = new Set();
      for (const inst of instances) {
        if (inst.status === 'cancelled') continue;
        const t = +new Date(inst.originalStartTime?.dateTime || inst.start.dateTime);
        seen.add(t);
        const dbRow = byTime.get(t);
        if (dbRow && dbRow.status === 'confirmed') continue;
        toCancel++;
        const why = dbRow ? `הפגישה ב-DB ${dbRow.status}` : 'אין פגישה בסדרה בזמן הזה';
        console.log(`  מבטל  מופע ${r.therapist_name || ''} ${il(t)} — ${why}`);
        if (APPLY) {
          await cal.events.patch({ calendarId, eventId: inst.id, resource: { status: 'cancelled' } });
          await sleep(120);
        }
      }
      // רק פגישות שבטווח האירוע החוזר הזה (מהעוגן ועד העוגן הבא בסדרה, אם יש)
      const nextAnchor = rows.find(x => x.series_id === r.series_id && anchorKinds.get(x.id) === 'anchor'
        && new Date(x.start_time) > new Date(r.start_time));
      for (const x of seriesRows) {
        const t = +new Date(x.start_time);
        if (x.status !== 'confirmed' || t < +now || t < +new Date(r.start_time)) continue;
        if (nextAnchor && t >= +new Date(nextAnchor.start_time)) continue;
        if (!seen.has(t)) missing.push(`#${x.id} ${r.therapist_name || ''} ${il(t)}`);
      }
    }
    console.log(`\nסיכום שלב 2: ${toCancel} מופעים ${APPLY ? 'בוטלו' : 'יבוטלו'} בגוגל.`);
    if (missing.length) {
      console.log(`${missing.length} פגישות מאושרות בסדרה בלי מופע תואם בגוגל (לבדיקה ידנית, לא מטופל אוטומטית):`);
      for (const m of missing) console.log(`  ${m}`);
    }

    if (!APPLY) console.log('\nזו הרצת ניסיון. להרצה בפועל הוסף --apply');
  } catch (e) {
    console.error('שגיאה:', e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();
