const nodemailer = require('nodemailer');

const EMAIL_TIMEOUT_MS = 15_000;

function smtpTransporter() {
    if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
        throw new Error('EMAIL_USER and EMAIL_PASS are required for the local SMTP fallback.');
    }

    return nodemailer.createTransport({
        service: 'gmail',
        auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
        connectionTimeout: EMAIL_TIMEOUT_MS,
        greetingTimeout: EMAIL_TIMEOUT_MS,
        socketTimeout: EMAIL_TIMEOUT_MS
    });
}

async function sendEmail({ to, subject, html, textContent, from }) {
    if (process.env.EMAIL_PROVIDER === 'test') return { id: 'test-email' };

    if (process.env.BREVO_API_KEY) {
        const response = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'api-key': process.env.BREVO_API_KEY,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                sender: { name: 'Ghamsu Attendance', email: from || process.env.EMAIL_FROM },
                to: [{ email: to }],
                subject,
                htmlContent: html,
                textContent: textContent || html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
            }),
            signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS)
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(`Brevo request failed (${response.status}): ${payload.message || 'unknown error'}`);
        }
        return payload;
    }

    if (process.env.NODE_ENV === 'production') {
        throw new Error('BREVO_API_KEY and EMAIL_FROM are required for production email delivery.');
    }

    return smtpTransporter().sendMail({
        from: from || `"Admin Team" <${process.env.EMAIL_USER}>`,
        to,
        subject,
        html
    });
}

module.exports = { sendEmail };
