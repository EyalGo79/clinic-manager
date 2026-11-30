const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { isAdmin, isAdminOrTherapist } = require('../middleware/auth');
const { round2, calcRateFromTiers, timeToMinutes } = require('../lib/billing');

// שלוף slots פעילים לחודש נתון (מסנן לפי end_date אם קיים)
async function fetchActiveSlots(therapistId, year, month) {
  const y = parseInt(year);
  const m = parseInt(month);
  const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
  const result = await pool.query(
    `SELECT day_of_week, start_time, end_time
     FROM therapist_slots
     WHERE therapist_id = $1
       AND active = true
       AND (end_date IS NULL OR end_date >= $2)`,
    [therapistId, monthStart]
  );
  return result.rows;
}

// מדרגות חיוב — נטענות מה-DB
async function fetchTiers() {
  const result = await pool.query(
    'SELECT max_hours, rate FROM rate_tiers ORDER BY max_hours ASC NULLS LAST'
  );
  return result.rows;
}

function calculateRateFromTiers(totalHours, tiers) {
  return calcRateFromTiers(totalHours, tiers);
}

// מחזיר כמה דקות מהפגישה חופפות לחלון slot (0 אם אין חפיפה)
function minutesInSlot(session, slots) {
  const start = new Date(session.start_time);
  const end   = new Date(session.end_time);

  // המר לשעון ישראל (Asia/Jerusalem)
  const toIsraelMinutes = (d) => {
    const israelStr = d.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hour12: false });
    const [h, m] = israelStr.split(':').map(Number);
    return h * 60 + m;
  };

  const dow      = new Date(start.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' })).getDay();
  const startMin = toIsraelMinutes(start);
  const endMin   = toIsraelMinutes(end);

  let overlap = 0;
  for (const slot of slots) {
    if (parseInt(slot.day_of_week) !== dow) continue;
    const slotStart = timeToMinutes(slot.start_time);
    const slotEnd   = timeToMinutes(slot.end_time);
    const overlapStart = Math.max(startMin, slotStart);
    const overlapEnd   = Math.min(endMin,   slotEnd);
    if (overlapEnd > overlapStart) overlap += overlapEnd - overlapStart;
  }
  return overlap;
}

// חישוב חיוב עם ססיות קבועות
// contractRatio: חלק מהחודש שבו הססיה הייתה פעילה (0–1). 1 = חודש מלא.
function calculateBilling(sessions, slots, slotRate, tiers, contractRatio = 1) {
  const calcRate = (h) => calculateRateFromTiers(h, tiers);
  const actualHours = sessions.reduce((sum, s) => sum + parseFloat(s.hours), 0);

  if (!slots || slots.length === 0) {
    const rate = calcRate(actualHours);
    return {
      hasSlot: false,
      fixedSlotHours: 0,
      slotRate: null,
      basePrice: 0,
      extraHours: round2(actualHours),
      totalHours: round2(actualHours),
      ratePerHour: rate,
      extraRatePerHour: rate,
      totalAmount: round2(actualHours * rate),
      contractRatio: 1,
    };
  }

  const slotMinutesPerWeek = slots.reduce((sum, s) => {
    return sum + (timeToMinutes(s.end_time) - timeToMinutes(s.start_time));
  }, 0);
  // שעות חודש מלא × יחס ימי הססיה.
  // הכפלה ב-4 היא פישוט עסקי מכוון: כל ססיה שבועית מחויבת כ-4 מופעים בחודש,
  // ללא קשר לשאלה אם לחודש הקלנדרי יש 4 או 5 מופעים של אותו יום בשבוע.
  // (אם אי-פעם ירצו לחייב לפי מספר המופעים בפועל — כאן המקום לשנות.)
  const fullMonthSlotHours = round2((slotMinutesPerWeek / 60) * 4);
  const fixedSlotHours = round2(fullMonthSlotHours * contractRatio);

  const fullBasePrice = slotRate ? round2(parseFloat(slotRate)) : round2(fullMonthSlotHours * calcRate(fullMonthSlotHours));
  const basePrice = round2(fullBasePrice * contractRatio);
  const effectiveHourlyRate = fixedSlotHours > 0 ? round2(basePrice / fixedSlotHours) : calcRate(0);

  const extraHours = round2(
    sessions.reduce((sum, s) => {
      const sessionMins = (new Date(s.end_time) - new Date(s.start_time)) / 60000;
      const inSlotMins  = minutesInSlot(s, slots);
      const extraMins   = Math.max(0, sessionMins - inSlotMins);
      return sum + extraMins / 60;
    }, 0)
  );

  const totalHours = round2(fixedSlotHours + extraHours);
  const rateOnTotal = calcRate(totalHours);
  const totalAtRate = round2(totalHours * rateOnTotal);
  const totalAmount = round2(Math.max(basePrice, totalAtRate));

  return {
    hasSlot: true,
    fixedSlotHours,
    slotRate: slotRate ? round2(parseFloat(slotRate)) : null,
    basePrice,
    extraHours,
    totalHours,
    ratePerHour: effectiveHourlyRate,
    extraRatePerHour: rateOnTotal,
    totalAmount,
    contractRatio,
  };
}

// שווי זיכוי שעות כולל — מכבד תעריף מותאם (rate) פר-שורה; נופל לתעריף המטפל אם ריק
function creditValue(adjs, fallbackRate) {
  return adjs
    .filter(a => a.type === 'credit_hours')
    .reduce((s, a) => s + parseFloat(a.value) * (a.rate != null ? parseFloat(a.rate) : fallbackRate), 0);
}

// מחזיר את החלק היחסי מהחודש שבו הססיה הייתה פעילה (0–1)
// 0 = אין ססיה בחודש זה כלל, 1 = חודש מלא מכוסה
async function getContractRatio(therapistId, year, month) {
  const y = parseInt(year);
  const m = parseInt(month);
  const daysInMonth = new Date(y, m, 0).getDate();

  // כל ההשוואות הן string YYYY-MM-DD — ללא בעיות timezone
  const monthStartStr = `${y}-${String(m).padStart(2, '0')}-01`;
  // חודש דצמבר
  const nextYear  = m === 12 ? y + 1 : y;
  const nextMonth = m === 12 ? 1 : m + 1;
  const monthEndStrFixed = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01`;

  const result = await pool.query(
    `SELECT TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
            TO_CHAR(end_date,   'YYYY-MM-DD') AS end_date
     FROM slot_contracts
     WHERE therapist_id = $1
       AND start_date < $3::date
       AND end_date   >= ($2::date - INTERVAL '1 day')
     ORDER BY start_date`,
    [therapistId, monthStartStr, monthEndStrFixed]
  );

  if (!result.rows.length) return 0;

  // מיזוג חוזות רצופים (כולל פער של יום אחד) לטווח אחד
  let mergedStart = null;
  let mergedEnd   = null;
  for (const row of result.rows) {
    const cs = row.start_date;
    const ce = row.end_date;
    if (mergedStart === null) {
      mergedStart = cs;
      mergedEnd   = ce;
    } else {
      // בדוק אם הפער בין סיום הקודם לתחילת הנוכחי הוא לכל היותר יום אחד
      const prevEnd  = new Date(mergedEnd + 'T00:00:00Z');
      const nextStart = new Date(cs + 'T00:00:00Z');
      if (nextStart - prevEnd <= 86400000) {
        if (ce > mergedEnd) mergedEnd = ce;
      } else {
        break;
      }
    }
  }

  if (mergedStart === null) return 0;

  const effectiveStart = mergedStart > monthStartStr ? mergedStart : monthStartStr;
  const effectiveEnd   = mergedEnd   < monthEndStrFixed ? mergedEnd   : monthEndStrFixed;
  if (effectiveEnd <= effectiveStart) return 0;

  const startD = new Date(effectiveStart + 'T00:00:00Z');
  const endD   = new Date(effectiveEnd   + 'T00:00:00Z');
  const overlapDays = (endD - startD) / 86400000;
  return round2(overlapDays / daysInMonth);
}

// האם החודש כבר עבר (לפני החודש הנוכחי)
function isPastMonth(year, month) {
  const now = new Date();
  const y = parseInt(year);
  const m = parseInt(month);
  return y < now.getFullYear() || (y === now.getFullYear() && m < now.getMonth() + 1);
}

// הוסף הנחה חודשית קבועה כ-billing_adjustment אם עדיין לא קיימת
async function ensureMonthlyDiscount(therapistId, year, month, monthlyDiscount) {
  if (!monthlyDiscount || parseFloat(monthlyDiscount) <= 0) return;
  const existing = await pool.query(
    `SELECT id FROM billing_adjustments
     WHERE therapist_id = $1 AND year = $2 AND month = $3 AND type = 'monthly_discount'`,
    [therapistId, year, month]
  );
  if (existing.rows.length === 0) {
    await pool.query(
      `INSERT INTO billing_adjustments (therapist_id, year, month, type, value, note)
       VALUES ($1, $2, $3, 'monthly_discount', $4, 'הנחה חודשית קבועה')`,
      [therapistId, year, month, parseFloat(monthlyDiscount)]
    );
  }
}

// שלוף snapshot קיים מ-invoices
async function getSnapshot(therapistId, year, month) {
  const result = await pool.query(
    'SELECT * FROM invoices WHERE therapist_id = $1 AND year = $2 AND month = $3',
    [therapistId, year, month]
  );
  return result.rows[0] || null;
}

// צור snapshot ושמור ב-invoices (לא דורס קיים)
async function createSnapshot(therapistId, year, month) {
  const [sessionsRes, therapistRes, adjRes, tiers] = await Promise.all([
    pool.query(
      `SELECT start_time, end_time,
              EXTRACT(EPOCH FROM (COALESCE(original_end_time, end_time) - start_time)) / 3600 AS hours
       FROM sessions
       WHERE therapist_id = $1
         AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $2
         AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $3
         AND status IN ('confirmed', 'cancelled_charged')
         AND cancellation_waived = false`,
      [therapistId, year, month]
    ),
    pool.query('SELECT slot_rate FROM therapists WHERE id = $1', [therapistId]),
    pool.query('SELECT type, value, rate FROM billing_adjustments WHERE therapist_id = $1 AND year = $2 AND month = $3', [therapistId, year, month]),
    fetchTiers(),
  ]);

  const { slot_rate } = therapistRes.rows[0] || {};
  const slotsRows = await fetchActiveSlots(therapistId, year, month);
  const contractRatio = await getContractRatio(therapistId, year, month);
  const billing = calculateBilling(sessionsRes.rows, slotsRows, slot_rate, tiers, contractRatio);

  const adjs = adjRes.rows;
  const discountAmount = adjs.filter(a => ['discount_amount', 'monthly_discount'].includes(a.type)).reduce((s, a) => s + parseFloat(a.value), 0);
  const credit = creditValue(adjs, billing.extraRatePerHour || billing.ratePerHour);
  const finalAmount = round2(Math.max(0, billing.totalAmount - credit - discountAmount));

  const result = await pool.query(
    `INSERT INTO invoices
       (therapist_id, year, month, total_hours, total_amount, rate_per_hour,
        has_slot, base_price, extra_hours, fixed_slot_hours, slot_rate_snapshot, extra_rate_per_hour)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ON CONFLICT (therapist_id, year, month) DO NOTHING
     RETURNING *`,
    [therapistId, year, month,
     billing.totalHours, billing.totalAmount, billing.ratePerHour,
     billing.hasSlot, billing.basePrice, billing.extraHours, billing.fixedSlotHours,
     billing.slotRate, billing.extraRatePerHour || null]
  );
  return result.rows[0] || await getSnapshot(therapistId, year, month);
}

// המר שורת invoice ל-billing format
function invoiceToBilling(inv) {
  return {
    hasSlot: inv.has_slot,
    fixedSlotHours: parseFloat(inv.fixed_slot_hours) || 0,
    slotRate: inv.slot_rate_snapshot ? parseFloat(inv.slot_rate_snapshot) : null,
    basePrice: parseFloat(inv.base_price) || 0,
    extraHours: parseFloat(inv.extra_hours) || 0,
    totalHours: parseFloat(inv.total_hours),
    ratePerHour: parseFloat(inv.rate_per_hour),
    extraRatePerHour: inv.extra_rate_per_hour ? parseFloat(inv.extra_rate_per_hour) : parseFloat(inv.rate_per_hour),
    totalAmount: parseFloat(inv.total_amount),
  };
}

// GET /api/billing/locked/:year/:month — האם החודש נעול
router.get('/locked/:year/:month', isAdmin, async (req, res) => {
  const { year, month } = req.params;
  try {
    const result = await pool.query(
      'SELECT COUNT(*) FROM invoices WHERE year = $1 AND month = $2',
      [year, month]
    );
    res.json({ locked: parseInt(result.rows[0].count) > 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/billing/lock/:year/:month — ביטול נעילה
router.delete('/lock/:year/:month', isAdmin, async (req, res) => {
  const { year, month } = req.params;
  try {
    const result = await pool.query(
      'DELETE FROM invoices WHERE year = $1 AND month = $2',
      [year, month]
    );
    res.json({ unlocked: result.rowCount, year: parseInt(year), month: parseInt(month) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/billing/lock/:year/:month — נעילת חודש: שמור snapshot לכל המטפלים
router.post('/lock/:year/:month', isAdmin, async (req, res) => {
  const { year, month } = req.params;
  try {
    const [therapistsRes, tiers] = await Promise.all([
      pool.query('SELECT id, slot_rate FROM therapists WHERE is_admin = false'),
      fetchTiers(),
    ]);
    const results = await Promise.all(therapistsRes.rows.map(async (t) => {
      const sessionsRes = await pool.query(
        `SELECT start_time, end_time,
                EXTRACT(EPOCH FROM (COALESCE(original_end_time, end_time) - start_time)) / 3600 AS hours
         FROM sessions
         WHERE therapist_id = $1
           AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $2
           AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $3
           AND status IN ('confirmed', 'cancelled_charged')
           AND cancellation_waived = false`,
        [t.id, year, month]
      );
      const slotsRows = await fetchActiveSlots(t.id, year, month);
      const contractRatio = await getContractRatio(t.id, year, month);
      const billing = calculateBilling(sessionsRes.rows, slotsRows, t.slot_rate, tiers, contractRatio);
      await pool.query(
        `INSERT INTO invoices
           (therapist_id, year, month, total_hours, total_amount, rate_per_hour,
            has_slot, base_price, extra_hours, fixed_slot_hours, slot_rate_snapshot, extra_rate_per_hour)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (therapist_id, year, month) DO UPDATE SET
           total_hours=$4, total_amount=$5, rate_per_hour=$6,
           has_slot=$7, base_price=$8, extra_hours=$9,
           fixed_slot_hours=$10, slot_rate_snapshot=$11, extra_rate_per_hour=$12,
           generated_at=NOW()`,
        [t.id, year, month,
         billing.totalHours, billing.totalAmount, billing.ratePerHour,
         billing.hasSlot, billing.basePrice, billing.extraHours, billing.fixedSlotHours,
         billing.slotRate, billing.extraRatePerHour || null]
      );
      return t.id;
    }));
    res.json({ locked: results.length, year: parseInt(year), month: parseInt(month) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/billing/summary/:year/:month
router.get('/summary/:year/:month', isAdmin, async (req, res) => {
  const { year, month } = req.params;
  try {
    const [therapistsResult, tiers] = await Promise.all([
      pool.query('SELECT id, name, email, slot_rate, monthly_discount FROM therapists WHERE is_admin = false ORDER BY name'),
      fetchTiers(),
    ]);
    const therapists = therapistsResult;

    const summary = await Promise.all(
      therapists.rows.map(async (t) => {
        let billing;

        if (isPastMonth(year, month)) {
          const snapshot = await getSnapshot(t.id, year, month);
          if (snapshot) {
            billing = invoiceToBilling(snapshot);
          } else {
            // אין snapshot — חישוב חי
            const sessionsRes = await pool.query(
              `SELECT start_time, end_time,
                      EXTRACT(EPOCH FROM (COALESCE(original_end_time, end_time) - start_time)) / 3600 AS hours
               FROM sessions
               WHERE therapist_id = $1
                 AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $2
                 AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $3
                 AND status IN ('confirmed', 'cancelled_charged')
                 AND cancellation_waived = false`,
              [t.id, year, month]
            );
            const slotsRows1 = await fetchActiveSlots(t.id, year, month);
            const ratio1 = await getContractRatio(t.id, year, month);
            billing = calculateBilling(sessionsRes.rows, slotsRows1, t.slot_rate, tiers, ratio1);
          }
        } else {
          // חודש נוכחי — חישוב חי
          const sessionsRes = await pool.query(
            `SELECT start_time, end_time,
                    EXTRACT(EPOCH FROM (COALESCE(original_end_time, end_time) - start_time)) / 3600 AS hours
             FROM sessions
             WHERE therapist_id = $1
               AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $2
               AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $3
               AND status IN ('confirmed', 'cancelled_charged')
               AND cancellation_waived = false`,
            [t.id, year, month]
          );
          const slotsRows2 = await fetchActiveSlots(t.id, year, month);
          const ratio2 = await getContractRatio(t.id, year, month);
          billing = calculateBilling(sessionsRes.rows, slotsRows2, t.slot_rate, tiers, ratio2);
          await ensureMonthlyDiscount(t.id, year, month, t.monthly_discount);
        }

        // זיכויים — תמיד חיים (גם לחודשים נעולים)
        const adjRes = await pool.query(
          'SELECT type, value, rate FROM billing_adjustments WHERE therapist_id = $1 AND year = $2 AND month = $3',
          [t.id, year, month]
        );
        const adjs = adjRes.rows;
        const creditHours = adjs.filter(a => a.type === 'credit_hours').reduce((s, a) => s + parseFloat(a.value), 0);
        const discountAmount = adjs.filter(a => ['discount_amount', 'monthly_discount'].includes(a.type)).reduce((s, a) => s + parseFloat(a.value), 0);
        const chargeAmount = adjs.filter(a => a.type === 'manual_charge').reduce((s, a) => s + parseFloat(a.value), 0);
        const credit = creditValue(adjs, billing.extraRatePerHour || billing.ratePerHour);
        // זיכוי והנחה מחוסרים (עם רצפת 0); חיוב ידני מתווסף אחרי הרצפה — נספר תמיד
        const totalAmount = round2(Math.max(0, billing.totalAmount - credit - discountAmount) + chargeAmount);

        return { id: t.id, name: t.name, email: t.email, ...billing, totalAmount, creditHours, creditValue: round2(credit), discountAmount, chargeAmount };
      })
    );

    // שלוף הערות לכל המטפלים בבת אחת
    const notesRes = await pool.query(
      'SELECT therapist_id, note FROM billing_notes WHERE year = $1 AND month = $2',
      [year, month]
    );
    const notesMap = Object.fromEntries(notesRes.rows.map(r => [r.therapist_id, r.note]));
    const summaryWithNotes = summary.map(t => ({ ...t, note: notesMap[t.id] || '' }));

    // מסנן מטפלים ללא חיובים (totalHours = 0 ו-totalAmount = 0 ואין ססיה) — אך משאיר מי שיש לו חיוב ידני
    const active = summaryWithNotes.filter(t => t.totalHours > 0 || t.hasSlot || t.chargeAmount > 0);

    res.json({ year: parseInt(year), month: parseInt(month), therapists: active });
  } catch (err) {
    console.error('billing summary error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/billing/:therapistId/:year/:month
router.get('/:therapistId/:year/:month', isAdminOrTherapist, async (req, res) => {
  const { therapistId, year, month } = req.params;

  if (!/^\d+$/.test(therapistId)) {
    return res.status(400).json({ error: 'therapistId לא תקין' });
  }
  if (req.user.role === 'therapist' && req.user.id !== parseInt(therapistId, 10)) {
    return res.status(403).json({ error: 'אין הרשאה' });
  }

  try {
    const [therapistResult, tiers] = await Promise.all([
      pool.query('SELECT name, email, slot_rate, monthly_discount FROM therapists WHERE id = $1', [therapistId]),
      fetchTiers(),
    ]);
    if (!therapistResult.rows[0]) return res.status(404).json({ error: 'מטפל לא נמצא' });

    // שלוף sessions תמיד (לצורך תצוגת רשימת הפגישות)
    const [sessionsRes, allSlotsRes] = await Promise.all([
      pool.query(
        `SELECT id, start_time, end_time, original_end_time, status,
                EXTRACT(EPOCH FROM (COALESCE(original_end_time, end_time) - start_time)) / 3600 AS hours
         FROM sessions
         WHERE therapist_id = $1
           AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $2
           AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $3
           AND status IN ('confirmed', 'cancelled_charged')
           AND cancellation_waived = false
         ORDER BY start_time`,
        [therapistId, year, month]
      ),
      pool.query(
        'SELECT id, day_of_week, start_time, end_time, end_date FROM therapist_slots WHERE therapist_id = $1 AND active = true ORDER BY day_of_week, start_time',
        [therapistId]
      ),
    ]);

    // slots פעילים לחודש זה (מסוננים לפי end_date)
    const activeSlotsForMonth = await fetchActiveSlots(therapistId, year, month);

    let billing;
    let frozenSlots = activeSlotsForMonth;

    if (isPastMonth(year, month)) {
      const snapshot = await getSnapshot(therapistId, year, month);
      if (snapshot) {
        billing = invoiceToBilling(snapshot);
      } else {
        const { slot_rate, monthly_discount } = therapistResult.rows[0];
        const ratio = await getContractRatio(therapistId, year, month);
        billing = calculateBilling(sessionsRes.rows, activeSlotsForMonth, slot_rate, tiers, ratio);
        await ensureMonthlyDiscount(therapistId, year, month, monthly_discount);
      }
    } else {
      const { slot_rate, monthly_discount } = therapistResult.rows[0];
      const ratio = await getContractRatio(therapistId, year, month);
      billing = calculateBilling(sessionsRes.rows, activeSlotsForMonth, slot_rate, tiers, ratio);
      await ensureMonthlyDiscount(therapistId, year, month, monthly_discount);
    }

    // סמן כל פגישה לפי חפיפה ל-slot
    const sessions = sessionsRes.rows.map(s => {
      if (frozenSlots.length === 0) return { ...s, inSlot: null };
      const sessionMins = (new Date(s.end_time) - new Date(s.start_time)) / 60000;
      const inSlotMins  = minutesInSlot(s, frozenSlots);
      const inSlot = inSlotMins === 0 ? false
        : inSlotMins >= sessionMins ? true
        : 'partial';
      return { ...s, inSlot };
    });

    res.json({
      therapist: therapistResult.rows[0],
      year: parseInt(year),
      month: parseInt(month),
      slots: allSlotsRes.rows,
      sessions,
      isSnapshot: isPastMonth(year, month),
      ...billing,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/billing/:therapistId/:year/:month/adjustments
router.get('/:therapistId/:year/:month/adjustments', isAdminOrTherapist, async (req, res) => {
  const { therapistId, year, month } = req.params;
  if (req.user.role === 'therapist' && req.user.id !== parseInt(therapistId, 10)) {
    return res.status(403).json({ error: 'אין הרשאה' });
  }
  try {
    const result = await pool.query(
      'SELECT id, type, value, rate, note, created_at FROM billing_adjustments WHERE therapist_id = $1 AND year = $2 AND month = $3 ORDER BY created_at',
      [therapistId, year, month]
    );
    res.json({ adjustments: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/billing/:therapistId/:year/:month/adjustments
router.post('/:therapistId/:year/:month/adjustments', isAdmin, async (req, res) => {
  const { therapistId, year, month } = req.params;
  const { type, value, note, rate } = req.body;
  const valueNum = parseFloat(value);
  if (!type || !Number.isFinite(valueNum) || valueNum <= 0) {
    return res.status(400).json({ error: 'סוג וערך חיובי הם שדות חובה' });
  }
  if (!['credit_hours', 'discount_amount', 'manual_charge'].includes(type)) {
    return res.status(400).json({ error: 'סוג לא תקין' });
  }
  let rateVal = null;
  if (rate != null && rate !== '') {
    rateVal = parseFloat(rate);
    if (!(rateVal > 0)) {
      return res.status(400).json({ error: 'תעריף חייב להיות חיובי' });
    }
    if (type !== 'credit_hours') {
      return res.status(400).json({ error: 'תעריף רלוונטי רק לזיכוי שעות' });
    }
  }
  try {
    const result = await pool.query(
      `INSERT INTO billing_adjustments (therapist_id, year, month, type, value, rate, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, type, value, rate, note, created_at`,
      [therapistId, year, month, type, valueNum, rateVal, note || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/billing/adjustments/:adjId
router.delete('/adjustments/:adjId', isAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM billing_adjustments WHERE id = $1', [req.params.adjId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/billing/:therapistId/:year/:month/save
router.post('/:therapistId/:year/:month/save', isAdmin, async (req, res) => {
  const { therapistId, year, month } = req.params;
  try {
    const [sessionsRes, therapistRes, tiers] = await Promise.all([
      pool.query(
        `SELECT start_time, end_time,
              EXTRACT(EPOCH FROM (COALESCE(original_end_time, end_time) - start_time)) / 3600 AS hours
         FROM sessions
         WHERE therapist_id = $1
           AND EXTRACT(YEAR FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $2
           AND EXTRACT(MONTH FROM start_time AT TIME ZONE 'Asia/Jerusalem') = $3
           AND status IN ('confirmed', 'cancelled_charged')
           AND cancellation_waived = false`,
        [therapistId, year, month]
      ),
      pool.query('SELECT slot_rate FROM therapists WHERE id = $1', [therapistId]),
      fetchTiers(),
    ]);

    const { slot_rate } = therapistRes.rows[0] || {};
    const saveSlotsRows = await fetchActiveSlots(therapistId, year, month);
    const saveRatio = await getContractRatio(therapistId, year, month);
    const billing = calculateBilling(sessionsRes.rows, saveSlotsRows, slot_rate, tiers, saveRatio);

    const result = await pool.query(
      `INSERT INTO invoices
         (therapist_id, year, month, total_hours, total_amount, rate_per_hour,
          has_slot, base_price, extra_hours, fixed_slot_hours, slot_rate_snapshot, extra_rate_per_hour)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (therapist_id, year, month)
       DO UPDATE SET
         total_hours = $4, total_amount = $5, rate_per_hour = $6,
         has_slot = $7, base_price = $8, extra_hours = $9,
         fixed_slot_hours = $10, slot_rate_snapshot = $11, extra_rate_per_hour = $12,
         generated_at = NOW()
       RETURNING *`,
      [therapistId, year, month,
       billing.totalHours, billing.totalAmount, billing.ratePerHour,
       billing.hasSlot, billing.basePrice, billing.extraHours, billing.fixedSlotHours,
       billing.slotRate, billing.extraRatePerHour || null]
    );
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/billing/:therapistId/:year/:month/note
router.get('/:therapistId/:year/:month/note', isAdmin, async (req, res) => {
  const { therapistId, year, month } = req.params;
  try {
    const result = await pool.query(
      'SELECT note FROM billing_notes WHERE therapist_id = $1 AND year = $2 AND month = $3',
      [therapistId, year, month]
    );
    res.json({ note: result.rows[0]?.note || '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/billing/:therapistId/:year/:month/note
router.put('/:therapistId/:year/:month/note', isAdmin, async (req, res) => {
  const { therapistId, year, month } = req.params;
  const { note } = req.body;
  try {
    await pool.query(
      `INSERT INTO billing_notes (therapist_id, year, month, note, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (therapist_id, year, month) DO UPDATE SET note = $4, updated_at = NOW()`,
      [therapistId, year, month, note || '']
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;