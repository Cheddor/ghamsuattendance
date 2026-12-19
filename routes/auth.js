const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const nodemailer = require('nodemailer');
const pool = require('../config/db');
const validatePassword = require('../middleware/validatepassword');

// This router follows the live application's members model. It is intentionally
// not mounted yet because server.js remains the canonical route registration
// until the HTTP routes are modularized as a separate task.
const router = express.Router();
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
});

router.post('/forgot-password', async (req, res) => {
  const { email } = req.body;
  try {
    const result = await pool.query('SELECT id, email FROM members WHERE email = $1', [email]);
    if (result.rows.length) {
      const token = jwt.sign({ id: result.rows[0].id }, process.env.JWT_RESET_SECRET, { expiresIn: '15m' });
      const baseUrl = (process.env.FRONTEND_URL || `http://localhost:${process.env.PORT || 8000}`).replace(/\/$/, '');
      await transporter.sendMail({
        from: `"Admin Team" <${process.env.EMAIL_USER}>`,
        to: result.rows[0].email,
        subject: 'Secure Password Reset Request',
        text: `Reset your password: ${baseUrl}/reset-password.html?token=${token}`
      });
    }
    return res.json({ success: true, message: 'If registered, a reset link was sent.' });
  } catch (error) {
    console.error('Password reset request failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to process the request.' });
  }
});

router.post('/reset-password', validatePassword, async (req, res) => {
  const { token, newPassword } = req.body;
  try {
    const decoded = jwt.verify(token, process.env.JWT_RESET_SECRET);
    const password = await bcrypt.hash(newPassword, 12);
    await pool.query('UPDATE members SET password = $1 WHERE id = $2', [password, decoded.id]);
    return res.json({ success: true, message: 'Password updated successfully.' });
  } catch (error) {
    if (error.name === 'TokenExpiredError') return res.status(401).json({ success: false, message: 'Link expired.' });
    return res.status(400).json({ success: false, message: 'Invalid request.' });
  }
});

module.exports = router;
