const { notificationsAllowed, sendAlertMail } = require('./alert-mail.service');

const typeLabels = {
  recomendacion: 'Recomendación',
  opinion: 'Opinión',
  bug: 'Reporte de error',
  mejora: 'Sugerencia de mejora'
};

function display(value) {
  return value == null || value === '' ? 'No informado' : String(value);
}

function escapeHtml(value) {
  return display(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

async function notifyFeedback(feedback) {
  if (!notificationsAllowed() || process.env.MAIL_ALERTS_ENABLED !== 'true') return;

  const type = Object.hasOwn(typeLabels, feedback.tipo) ? typeLabels[feedback.tipo] : display(feedback.tipo);
  const fields = [
    ['Nombre', feedback.userName],
    ['Correo', feedback.userEmail],
    ['Rol', feedback.userRole],
    ['Fecha informada', feedback.fecha]
  ];
  const rows = fields.map(([label, value]) => `
    <tr>
      <td style="padding:10px 0;color:#64748b;font-size:14px;vertical-align:top;width:130px;">${label}</td>
      <td style="padding:10px 0;color:#1e293b;font-size:14px;word-break:break-word;">${escapeHtml(value)}</td>
    </tr>`).join('');

  await sendAlertMail({
    subject: `Nuevo feedback en Pulso VAM - ${type.replace(/[\r\n]/g, ' ')}`,
    text: `Nuevo feedback en Pulso VAM\nTipo: ${type}\n${fields.map(([label, value]) => `${label}: ${display(value)}`).join('\n')}\n\nMensaje:\n${display(feedback.mensaje)}`,
    html: `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Nuevo feedback</title></head>
<body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:Arial,sans-serif;color:#1e293b;">
  <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:620px;margin:0 auto;">
    <tr><td style="padding:30px;background:#4338ca;color:#ffffff;border-radius:16px 16px 0 0;">
      <p style="margin:0 0 12px;font-size:12px;letter-spacing:2px;font-weight:bold;">PULSO VAM · FEEDBACK</p>
      <h1 style="margin:0;font-size:26px;line-height:1.25;">Una nueva voz para seguir mejorando</h1>
      <p style="margin:12px 0 0;color:#e0e7ff;font-size:15px;">Se recibió un nuevo mensaje de la comunidad.</p>
    </td></tr>
    <tr><td style="padding:30px;background:#ffffff;">
      <p style="margin:0 0 16px;color:#64748b;font-size:12px;font-weight:bold;letter-spacing:1px;">TIPO DE FEEDBACK</p>
      <span style="display:inline-block;padding:8px 14px;background:#eef2ff;color:#4338ca;border-radius:20px;font-size:14px;font-weight:bold;">${escapeHtml(type)}</span>
      <h2 style="margin:30px 0 12px;font-size:17px;">Mensaje</h2>
      <div style="padding:18px;background:#f8fafc;border-left:4px solid #6366f1;border-radius:4px;color:#334155;font-size:15px;line-height:1.6;word-break:break-word;">${escapeHtml(feedback.mensaje).replace(/\r\n|\r|\n/g, '<br>')}</div>
      <h2 style="margin:30px 0 8px;font-size:17px;">Información del remitente</h2>
      <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;">${rows}</table>
    </td></tr>
    <tr><td style="padding:20px 30px;background:#f8fafc;border-radius:0 0 16px 16px;color:#64748b;font-size:12px;line-height:1.5;">
      Notificación automática de Pulso VAM. La fecha corresponde al dato informado al enviar el feedback.
    </td></tr>
  </table>
</body>
</html>`
  });
  console.log('✅ Notificación de feedback enviada por EMAIL');
}

module.exports = { notifyFeedback };
