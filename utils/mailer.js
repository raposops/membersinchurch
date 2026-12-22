const nodemailer = require('nodemailer');

function getMailConfig() {
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const host = (process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;
  const from = (process.env.SMTP_FROM || user).trim();

  return {
    user,
    pass,
    host,
    port,
    secure,
    from,
    configurado: Boolean(user && pass)
  };
}

function isMailConfigured() {
  return getMailConfig().configurado;
}

function criarTransporter() {
  const cfg = getMailConfig();
  if (!cfg.configurado) {
    throw new Error('Serviço de e-mail (SMTP) não configurado. Defina SMTP_USER e SMTP_PASS no arquivo .env.');
  }

  if (cfg.host) {
    return nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: { user: cfg.user, pass: cfg.pass }
    });
  }

  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: cfg.user, pass: cfg.pass }
  });
}

async function enviarEmail({ to, subject, html, fromName, attachments }) {
  const cfg = getMailConfig();
  const transporter = criarTransporter();
  const fromLabel = fromName ? `"${String(fromName).replace(/["\r\n]/g, '')}" <${cfg.from}>` : cfg.from;

  return transporter.sendMail({
    from: fromLabel,
    to,
    subject,
    html,
    attachments
  });
}

module.exports = {
  getMailConfig,
  isMailConfigured,
  enviarEmail
};
