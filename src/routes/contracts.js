const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { isAdmin } = require('../middleware/auth');
const { round2, calcRateFromTiers, weeklyMinutesByTherapist } = require('../lib/billing');
const { extendSeriesToDate } = require('../lib/recurring');
const { materializeSlotSessions, cancelSessionsAfter } = require('../lib/slots');

// חידוש חוזים שפגו עם auto_renew=true — פונקציה משותפת לתזמון היומי (index.js)
// ולנקודת הקצה הידנית POST /renew-due. לכל חוזה שמתחדש:
//   1. יוצרת רשומת חוזה-המשך לתקופה הבאה (idempotent) ומכבה auto_renew על הישן.
//   2. מייצרת פגישות מהססיות השבועיות של המטפל עד האופק הכפול של החוזה המחודש,
//      כדי שהלוח לא יישאר ריק. נפילה חזרה לסדרות אם אין ססיות פעילות.
// מחזירה { renewed } — מספר החוזים שחודשו בפועל.
async function renewDueContracts() {
  const due = await pool.query(
    `SELECT * FROM slot_contracts WHERE auto_renew = true AND end_date <= CURRENT_DATE`
  );
  let renewed = 0;
  for (const c of due.rows) {
    const newStart = await pool.query(
      "SELECT ($1::date + interval '1 day')::date AS d", [c.end_date]
    ).then(r => r.rows[0].d);
    const newEnd = await pool.query(
      "SELECT ($1::date + ($2 * interval '1 month'))::date AS d", [newStart, c.duration_months]
    ).then(r => r.rows[0].d);

    // idempotent: אל תיצור חוזה המשך אם כבר קיים אחד שמתחיל באותו תאריך
    const ins = await pool.query(
      `INSERT INTO slot_contracts (therapist_id, start_date, duration_months, end_date, slot_rate, auto_renew, notes)
       SELECT $1, $2, $3, $4, $5, true, $6
       WHERE NOT EXISTS (
         SELECT 1 FROM slot_contracts
         WHERE therapist_id = $1 AND start_date = $2 AND duration_months = $3
       )`,
      [c.therapist_id, newStart, c.duration_months, newEnd, c.slot_rate, c.notes]
    );
    await pool.query('UPDATE slot_contracts SET auto_renew = false WHERE id = $1', [c.id]);
    if (ins.rowCount === 0) continue;
    renewed++;

    // ייצר פגישות מהססיות השבועיות. untilDate=null → materializeSlotSessions יחשב
    // את האופק הכפול לפי החוזה המחודש (end_date + duration_months) דרך resolveUntilDate.
    try {
      const { created, skipped, perSlot } = await materializeSlotSessions({
        therapistId: c.therapist_id,
        mode: 'skip',
      });
      if (perSlot.length === 0) {
        // אין ססיות פעילות — ננסה את מנגנון הסדרות הישן כנפילה חזרה.
        const untilDate = new Date(`${new Date(newEnd).toISOString().slice(0, 10)}T23:59:59+03:00`);
        const seriesRes = await pool.query(
          `SELECT series_id FROM sessions
           WHERE therapist_id = $1 AND series_id IS NOT NULL AND status = 'confirmed'
           GROUP BY series_id`,
          [c.therapist_id]
        );
        if (seriesRes.rows.length === 0) {
          console.warn(`contract renewal: therapist ${c.therapist_id} has no active slots or series — no sessions created for ${newStart}–${newEnd}`);
        }
        for (const row of seriesRes.rows) {
          try {
            await extendSeriesToDate({ seriesId: row.series_id, therapistId: c.therapist_id, untilDate, mode: 'skip' });
          } catch (e) {
            console.error(`contract renewal: extend series ${row.series_id} failed:`, e.message);
          }
        }
      } else {
        console.log(`contract renewal: therapist ${c.therapist_id} — created ${created}, skipped ${skipped} sessions from slots`);
      }
    } catch (e) {
      console.error(`contract renewal: materialize slots for therapist ${c.therapist_id} failed:`, e.message);
    }
    console.log(`Contract renewed: therapist ${c.therapist_id}, new period ${newStart} - ${newEnd}`);
  }
  return { renewed };
}

async function fetchTiers() {
  const r = await pool.query('SELECT max_hours, rate FROM rate_tiers ORDER BY max_hours ASC NULLS LAST');
  return r.rows;
}

// מחשב weekly_slot_minutes לכל מטפל
async function buildTherapistSlotData() {
  const slotsRes = await pool.query(
    'SELECT therapist_id, start_time, end_time FROM therapist_slots WHERE active = true'
  );
  return weeklyMinutesByTherapist(slotsRes.rows);
}

function computeMonthlyRate(weeklyMinutes, slotRate, tiers) {
  const monthlyHours = round2((weeklyMinutes / 60) * 4);
  if (slotRate) return { monthlyHours, monthlyRate: round2(parseFloat(slotRate)), auto: false };
  if (monthlyHours <= 0 || !tiers.length) return { monthlyHours, monthlyRate: 0, auto: true };
  const rate = calcRateFromTiers(monthlyHours, tiers);
  return { monthlyHours, monthlyRate: round2(monthlyHours * rate), auto: true };
}

// GET /api/contracts
router.get('/', isAdmin, async (req, res) => {
  try {
    const [contractsRes, tiers] = await Promise.all([
      pool.query(`
        SELECT c.*, t.name AS therapist_name
        FROM slot_contracts c
        LEFT JOIN therapists t ON c.therapist_id = t.id
        ORDER BY c.start_date DESC, t.name
      `),
      fetchTiers(),
    ]);
    const weeklyMinutes = await buildTherapistSlotData();

    const rows = contractsRes.rows.map(c => {
      const wMin = weeklyMinutes[c.therapist_id] || 0;
      const { monthlyHours, monthlyRate, auto } = computeMonthlyRate(wMin, c.slot_rate, tiers);
      return {
        ...c,
        weekly_slot_minutes: wMin,
        monthly_hours: monthlyHours,
        monthly_rate: monthlyRate,
        total_amount: round2(monthlyRate * c.duration_months),
        auto_rate: auto,
      };
    });
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contracts
router.post('/', isAdmin, async (req, res) => {
  const { therapist_id, start_date, duration_months, slot_rate, auto_renew, notes } = req.body;
  if (!therapist_id || !start_date || !duration_months) {
    return res.status(400).json({ error: 'therapist_id, start_date ו-duration_months הם חובה' });
  }
  if (![6, 12].includes(parseInt(duration_months))) {
    return res.status(400).json({ error: 'duration_months חייב להיות 6 או 12' });
  }
  try {
    const end_date = await pool.query(
      'SELECT ($1::date + ($2 * interval \'1 month\'))::date AS end_date',
      [start_date, duration_months]
    ).then(r => r.rows[0].end_date);

    const result = await pool.query(
      `INSERT INTO slot_contracts (therapist_id, start_date, duration_months, end_date, slot_rate, auto_renew, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [therapist_id, start_date, duration_months, end_date,
       slot_rate || null, auto_renew !== false, notes || null]
    );

    // מלא את הלוח מהססיות השבועיות לפי האופק של החוזה החדש (best-effort).
    let createdCount = 0;
    try {
      const r = await materializeSlotSessions({ therapistId: parseInt(therapist_id, 10), mode: 'skip' });
      createdCount = r.created;
    } catch (e) {
      console.error('POST contract: materialize slots failed:', e.message);
    }

    res.status(201).json({ ...result.rows[0], createdSessions: createdCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/contracts/:id
router.put('/:id', isAdmin, async (req, res) => {
  const { start_date, duration_months, slot_rate, auto_renew, notes } = req.body;
  try {
    const existing = await pool.query('SELECT * FROM slot_contracts WHERE id = $1', [req.params.id]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'לא נמצא' });

    const newStart = start_date || existing.rows[0].start_date;
    const newDuration = duration_months ? parseInt(duration_months) : existing.rows[0].duration_months;
    if (![6, 12].includes(newDuration)) return res.status(400).json({ error: 'duration_months חייב להיות 6 או 12' });

    const end_date = await pool.query(
      'SELECT ($1::date + ($2 * interval \'1 month\'))::date AS end_date',
      [newStart, newDuration]
    ).then(r => r.rows[0].end_date);

    const newAutoRenew = auto_renew !== undefined ? auto_renew : existing.rows[0].auto_renew;
    const result = await pool.query(
      `UPDATE slot_contracts
       SET start_date = $1, duration_months = $2, end_date = $3,
           slot_rate = $4, auto_renew = $5, notes = $6
       WHERE id = $7 RETURNING *`,
      [newStart, newDuration, end_date,
       slot_rate !== undefined ? (slot_rate || null) : existing.rows[0].slot_rate,
       newAutoRenew,
       notes !== undefined ? (notes || null) : existing.rows[0].notes,
       req.params.id]
    );

    const therapistId = existing.rows[0].therapist_id;
    const endOfDay = (d) => new Date(`${new Date(d).toISOString().slice(0, 10)}T23:59:59+03:00`);
    let cancelledCount = 0;
    let createdCount = 0;

    // ביטול חידוש אוטומטי (true→false): מוחק את פגישות החיץ שנוצרו מעבר לסוף החוזה.
    const autoRenewTurnedOff = existing.rows[0].auto_renew === true && newAutoRenew === false;

    if (new Date(end_date) < new Date(existing.rows[0].end_date) || autoRenewTurnedOff) {
      // החוזה התקצר, או בוטל החידוש — בטל פגישות עתידיות מעבר לתאריך הסיום (+מחיקה מגוגל).
      cancelledCount = await cancelSessionsAfter(therapistId, endOfDay(end_date));
    } else if (new Date(end_date) > new Date(existing.rows[0].end_date)) {
      // אם החוזה הוארך — מלא קדימה מהססיות (best-effort).
      try {
        const r = await materializeSlotSessions({ therapistId, mode: 'skip' });
        createdCount = r.created;
      } catch (e) {
        console.error('PUT contract: materialize slots failed:', e.message);
      }
    }

    res.json({ ...result.rows[0], cancelledSessions: cancelledCount, createdSessions: createdCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/contracts/:id
router.delete('/:id', isAdmin, async (req, res) => {
  try {
    const r = await pool.query(
      'DELETE FROM slot_contracts WHERE id = $1 RETURNING id, therapist_id, end_date',
      [req.params.id]
    );
    if (!r.rows[0]) return res.status(404).json({ error: 'לא נמצא' });

    // בטל פגישות עתידיות שכבר לא מכוסות ע"י חוזה. אם נותר חוזה פעיל אחר למטפל —
    // נשמור פגישות עד תאריך הסיום המאוחר ביותר שלו; אחרת נבטל הכל מ"עכשיו".
    const { therapist_id } = r.rows[0];
    const remaining = await pool.query(
      `SELECT MAX(end_date) AS max_end FROM slot_contracts
       WHERE therapist_id = $1 AND end_date >= CURRENT_DATE`,
      [therapist_id]
    );
    const coverUntil = remaining.rows[0]?.max_end;
    const afterDate = coverUntil
      ? new Date(`${new Date(coverUntil).toISOString().slice(0, 10)}T23:59:59+03:00`)
      : new Date();
    const cancelledCount = await cancelSessionsAfter(therapist_id, afterDate);

    res.json({ success: true, cancelledSessions: cancelledCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/contracts/renew-due — חידוש חוזים שפגו עם auto_renew=true
router.post('/renew-due', isAdmin, async (req, res) => {
  try {
    const { renewed } = await renewDueContracts();
    res.json({ success: true, renewed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.renewDueContracts = renewDueContracts;
