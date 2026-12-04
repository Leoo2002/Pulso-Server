let transporter;

function notificationsAllowed() {
  return process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';
}

function sendAlertMail(message) {
  if (!transporter) {
    transporter = require('nodemailer').createTransport({
      host: process.env.MAIL_HOST,
      port: parseInt(process.env.MAIL_PORT) || 587,
      secure: process.env.MAIL_SECURE === 'true',
      auth: {
        user: process.env.MAIL_USER,
        pass: process.env.MAIL_PASS
      }
    });
  }
  return transporter.sendMail({
    from: process.env.MAIL_FROM || 'seguridad@pulso.com',
    to: process.env.MAIL_ALERTS_TO || 'admin@empresa.com',
    cc: 'fabrizio.zambanini@konecta.com',
    ...message
  });
}

module.exports = { notificationsAllowed, sendAlertMail };
