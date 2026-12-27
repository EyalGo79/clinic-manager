const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const { hashPassword } = require('../lib/password');
const { isAdmin } = require('../middleware/auth');

const MIN_PASSWORD_LENGTH = 12;

// GET /api/settings/rate-tiers
router.get('/rate-tiers', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, max_hours, rate FROM rate_tiers ORDER BY max_hours ASC NULLS LAST'
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/rate-tiers
router.put('/rate-tiers', isAdmin, async (req, res) => {
  const { tiers } = req.body;
  if (!Array.isArray(tiers) || !tiers.length) {
    return res.status(400).json({ error: 'נדרש מערך של מדרגות' });
  }
  try {
    await Promise.all(
      tiers.map(t =>
        pool.query(
          'UPDATE rate_tiers SET rate = $1, effective_from = CURRENT_DATE WHERE id = $2',
          [t.rate, t.id]
        )
      )
    );
    const result = await pool.query(
      'SELECT id, max_hours, rate FROM rate_tiers ORDER BY max_hours ASC NULLS LAST'
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/settings/admins
router.get('/admins', isAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, email, is_calendar_primary, refresh_token IS NOT NULL AS has_token, password_hash IS NOT NULL AS has_password, created_at FROM admins ORDER BY created_at'
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/admins/:id/calendar-primary — הגדר אדמין ראשי לגוגל
router.put('/admins/:id/calendar-primary', isAdmin, async (req, res) => {
  try {
    await pool.query('UPDATE admins SET is_calendar_primary = false');
    await pool.query('UPDATE admins SET is_calendar_primary = true WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/settings/admins — אפשר עם סיסמה (משתמש שירות לכניסת מייל+סיסמה)
router.post('/admins', isAdmin, async (req, res) => {
  const { email, password } = req.body;
  if (!email) return res.status(400).json({ error: 'אימייל הוא שדה חובה' });
  if (password && String(password).length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `סיסמה חייבת להיות באורך ${MIN_PASSWORD_LENGTH} תווים לפחות` });
  }
  try {
    const passwordHash = password ? await hashPassword(String(password)) : null;
    const result = await pool.query(
      'INSERT INTO admins (email, password_hash) VALUES ($1, $2) RETURNING id, email, password_hash IS NOT NULL AS has_password, created_at',
      [email.trim().toLowerCase(), passwordHash]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'אימייל כבר קיים' });
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings/admins/:id/password — קביעה/החלפה/ביטול סיסמה (password ריק = ביטול)
router.put('/admins/:id/password', isAdmin, async (req, res) => {
  const { password } = req.body;
  if (password && String(password).length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `סיסמה חייבת להיות באורך ${MIN_PASSWORD_LENGTH} תווים לפחות` });
  }
  try {
    const passwordHash = password ? await hashPassword(String(password)) : null;
    const result = await pool.query(
      'UPDATE admins SET password_hash = $1 WHERE id = $2 RETURNING id, email, password_hash IS NOT NULL AS has_password',
      [passwordHash, req.params.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'מנהל לא נמצא' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/settings/admins/:id
router.delete('/admins/:id', isAdmin, async (req, res) => {
  if (req.user.id === parseInt(req.params.id, 10)) {
    return res.status(400).json({ error: 'לא ניתן למחוק את עצמך' });
  }
  try {
    await pool.query('DELETE FROM admins WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
