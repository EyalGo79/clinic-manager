const express = require('express');
const router = express.Router();
const passport = require('../config/passport');
const pool = require('../config/db');
const { verifyPassword } = require('../lib/password');
const { isAdmin } = require('../middleware/auth');

// כניסת מייל+סיסמה לאדמינים שיש להם סיסמה (למשל משתמש שירות).
// שגיאה גנרית אחת לכל כשל, כדי לא לחשוף אם האימייל קיים.
router.post('/login', async (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!email || !password) return res.redirect('/login/password?error=invalid');
  try {
    const result = await pool.query(
      'SELECT * FROM admins WHERE LOWER(email) = $1 AND password_hash IS NOT NULL',
      [email]
    );
    const admin = result.rows[0];
    const ok = admin ? await verifyPassword(password, admin.password_hash) : false;
    if (!ok) return res.redirect('/login/password?error=invalid');
    const user = { ...admin, role: 'admin', access_token: null, refresh_token: null };
    req.login(user, (err) => {
      if (err) return next(err);
      res.redirect('/admin');
    });
  } catch (err) {
    next(err);
  }
});

// התחברות אדמין — עם הרשאות קאלנדר
router.get('/google/admin', passport.authenticate('google-admin', {
  scope: ['profile', 'email', 'https://www.googleapis.com/auth/calendar'],
  accessType: 'offline',
  prompt: 'consent',
}));

// התחברות מטפל — ללא הרשאות קאלנדר
router.get('/google', passport.authenticate('google-therapist', {
  scope: ['profile', 'email'],
  accessType: 'online',
}));

router.get('/google/callback/admin',
  passport.authenticate('google-admin', { failureRedirect: '/login?error=not_registered' }),
  (req, res) => {
    res.redirect('/admin');
  }
);

// רענון טוקן + הגדרת אדמין ראשי — מפנה ל-OAuth ומחזיר להגדרות
router.get('/google/admin/refresh', isAdmin, passport.authenticate('google-admin-refresh', {
  scope: ['profile', 'email', 'https://www.googleapis.com/auth/calendar'],
  accessType: 'offline',
  prompt: 'consent',
}));

router.get('/google/callback/admin/refresh',
  passport.authenticate('google-admin-refresh', { failureRedirect: '/admin/settings.html?error=1' }),
  async (req, res) => {
    const pool = require('../config/db');
    try {
      await pool.query('UPDATE admins SET is_calendar_primary = false');
      await pool.query('UPDATE admins SET is_calendar_primary = true WHERE id = $1', [req.user.id]);
    } catch (e) {
      console.error('set primary error:', e.message);
    }
    res.redirect('/admin/settings.html?refreshed=1');
  }
);

router.get('/google/callback',
  passport.authenticate('google-therapist', { failureRedirect: '/login?error=not_registered' }),
  (req, res) => {
    if (req.user.role === 'admin') return res.redirect('/admin');
    res.redirect('/therapist');
  }
);

router.post('/logout', (req, res, next) => {
  req.logout((err) => {
    if (err) return next(err);
    res.redirect('/login');
  });
});

router.get('/me', (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'לא מחובר' });
  const { id, name, email, role } = req.user;
  // לאדמינים אין עמודת name בטבלה — ניפול לאימייל כדי לא להחזיר undefined
  res.json({ id, name: name || email, email, role });
});

module.exports = router;
