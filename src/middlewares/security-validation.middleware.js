/**
 * ============================================================================
 * MIDDLEWARE DE VALIDACIÓN DE SEGURIDAD
 * ============================================================================
 * 
 * Middleware que actúa como barrera de seguridad antes de procesar requests.
 * Protege contra:
 *   • XSS en parámetros de query
 *   • SQL Injection
 *   • Validación de tipos de datos
 *   • Rate limiting por validación fallida
 * 
 * @author Sistema de Seguridad Pulso
 * @version 2.0.0
 * ============================================================================
 */

const validateInput = require('../validators/input.validator');
const { notificationsAllowed, sendAlertMail } = require('../services/alert-mail.service');

const MAX_EVIDENCE_LENGTH = 1000;
const sensitiveField = /password|passwd|secret|token|authorization|cookie|credential|clave|contrase[ñn]a/i;

function evidence(field, value, match) {
  const text = typeof value === 'string' && !sensitiveField.test(field) ? value : null;
  let excerpt = text?.slice(0, MAX_EVIDENCE_LENGTH);
  if (excerpt && text.length > excerpt.length
      && /[\uD800-\uDBFF]/.test(excerpt[excerpt.length - 1])
      && /[\uDC00-\uDFFF]/.test(text[excerpt.length])) {
    excerpt = excerpt.slice(0, -1);
  }
  const rule = typeof match === 'object' && match !== null
    ? {
        tipo: match.type,
        patron: match.pattern,
        coincidencia_hex: text === null ? '[No incluido]' : Buffer.from(match.match, 'utf8').toString('hex')
      }
    : match;
  return {
    campo: field,
    regla: rule,
    codificacion: 'UTF-8 en hexadecimal',
    valor_hex: text === null ? '[No incluido]' : Buffer.from(excerpt, 'utf8').toString('hex'),
    valor_truncado: text !== null && text.length > MAX_EVIDENCE_LENGTH
  };
}

function visibleControls(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g,
      character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function escapeHtml(value) {
  return visibleControls(value)
    .replace(/[&<>"']/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[character]);
}

function defangLinks(value) {
  return value
    .replace(/\b(https?|ftp|file|mailto|javascript|data):/gi, '$1[:]')
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,63}\b/gi, domain => domain.replace(/\./g, '[.]'))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, address => address.replace(/\./g, '[.]'));
}

/**
 * Middleware para validar parámetros de query común en la aplicación
 * Uso: app.use(validateQueryParams);
 */
const validateQueryParams = (req, res, next) => {
  try {
    // Validar parámetros comunes que no tendrían que contener HTML
    const queryParams = req.query;
    const suspiciousPatterns = ['<', '>', 'script', 'onerror', 'onclick'];

    for (const [key, value] of Object.entries(queryParams)) {
      if (typeof value === 'string') {
        // Detectar patrones sospechosos
        const matchedPattern = suspiciousPatterns.find(pattern => value.toLowerCase().includes(pattern));
        if (matchedPattern) {
          res.locals.securityContext = { entrada_rechazada: evidence(key, value, matchedPattern) };
          console.warn(`🚨 ALERTA DE SEGURIDAD: Parámetro sospechoso detectado en query ${visibleControls(JSON.stringify(key).slice(0, 500))}`);
          return res.status(400).json({
            error: 'Parámetro inválido detectado',
            details: 'Los parámetros contienen caracteres o patrones no permitidos'
          });
        }
      }
    }

    next();
  } catch (error) {
    console.error('Error en middleware de validación:', error);
    res.status(500).json({ error: 'Error de validación interno' });
  }
};

/**
 * Middleware para validar y sanitizar body de requests POST/PUT
 * Especialmente útil para observaciones y campos de texto largo
 */
const validateRequestBody = (req, res, next) => {
  try {
    if (!req.body || Object.keys(req.body).length === 0) {
      return next();
    }

    // Sanitizar y validar campos de texto largo
    const textFields = ['obs1', 'obs2', 'observacion', 'observaciones', 'notas', 'comentario'];
    
    for (const field of textFields) {
      if (req.body[field]) {
        const validation = validateInput.validateText(req.body[field], {
          maxLength: 500,
          fieldName: field
        });

        if (!validation.isValid) {
          if (validation.securityMatch) {
            res.locals.securityContext = { entrada_rechazada: evidence(field, req.body[field], validation.securityMatch) };
          }
          return res.status(400).json({
            error: `Validación fallida en campo "${field}"`,
            details: validation.error
          });
        }

        // Asignar valor sanitizado
        req.body[field] = validation.value;
      }
    }

    next();
  } catch (error) {
    console.error('Error en validación de body:', error);
    res.status(500).json({ error: 'Error de validación interno' });
  }
};

/**
 * Middleware específico para validar cambios de francos
 * Usado en: POST /api/cambios/intercambiar-francos
 */
const validateFrancoExchange = (req, res, next) => {
  try {
    const { dni_agente1, dni_agente2, franco1, franco2, obs1, obs2, mail_lider } = req.body;

    // Validar DNIs
    const dniValidation1 = validateInput.validateDNI(dni_agente1);
    const dniValidation2 = validateInput.validateDNI(dni_agente2);

    if (!dniValidation1.isValid) {
      return res.status(400).json({
        error: 'DNI del agente 1 inválido',
        details: dniValidation1.error
      });
    }

    if (!dniValidation2.isValid) {
      return res.status(400).json({
        error: 'DNI del agente 2 inválido',
        details: dniValidation2.error
      });
    }

    // Validar email del líder
    const emailValidation = validateInput.validateEmail(mail_lider);
    if (!emailValidation.isValid) {
      return res.status(400).json({
        error: 'Email del líder inválido',
        details: emailValidation.error
      });
    }

    // Validar observaciones
    const obs1Validation = validateInput.validateText(obs1 || '', {
      maxLength: 300,
      minLength: 0,
      fieldName: 'Observaciones agente 1'
    });

    const obs2Validation = validateInput.validateText(obs2 || '', {
      maxLength: 300,
      minLength: 0,
      fieldName: 'Observaciones agente 2'
    });

    if (!obs1Validation.isValid) {
      if (obs1Validation.securityMatch) {
        res.locals.securityContext = { entrada_rechazada: evidence('obs1', obs1, obs1Validation.securityMatch) };
      }
      return res.status(400).json({
        error: 'Validación fallida',
        details: obs1Validation.error
      });
    }

    if (!obs2Validation.isValid) {
      if (obs2Validation.securityMatch) {
        res.locals.securityContext = { entrada_rechazada: evidence('obs2', obs2, obs2Validation.securityMatch) };
      }
      return res.status(400).json({
        error: 'Validación fallida',
        details: obs2Validation.error
      });
    }

    // Asignar valores validados al request
    req.validatedData = {
      dni_agente1: dniValidation1.value,
      dni_agente2: dniValidation2.value,
      franco1: Number(franco1),
      franco2: Number(franco2),
      obs1: obs1Validation.value,
      obs2: obs2Validation.value,
      mail_lider: emailValidation.value
    };

    next();
  } catch (error) {
    console.error('Error en validación de cambio de francos:', error);
    res.status(500).json({ error: 'Error de validación interno' });
  }
};

/**
 * Middleware específico para validar obtención de rango
 * Usado en: GET /api/email/rango
 */
const validateEmailRangoRequest = (req, res, next) => {
  try {
    const email = req.query.mail;

    if (!email) {
      return res.status(400).json({
        error: 'Parámetro requerido faltante',
        details: 'El parámetro "mail" es requerido'
      });
    }

    const emailValidation = validateInput.validateEmail(email);

    if (!emailValidation.isValid) {
      return res.status(400).json({
        error: 'Email inválido',
        details: emailValidation.error
      });
    }

    // Asignar email validado
    req.validatedData = { email: emailValidation.value };

    next();
  } catch (error) {
    console.error('Error en validación de email:', error);
    res.status(500).json({ error: 'Error de validación interno' });
  }
};

/**
 * Middleware específico para validar obtención de agentes
 * Usado en: GET /api/agentes
 */
const validateAgentesRequest = (req, res, next) => {
  try {
    const dni_lider = req.query.dni_lider;

    if (!dni_lider) {
      return res.status(400).json({
        error: 'Parámetro requerido faltante',
        details: 'El parámetro "dni_lider" es requerido'
      });
    }

    const dniValidation = validateInput.validateDNI(dni_lider);

    if (!dniValidation.isValid) {
      return res.status(400).json({
        error: 'DNI inválido',
        details: dniValidation.error
      });
    }

    // Asignar DNI validado
    req.validatedData = { dni_lider: dniValidation.value };

    next();
  } catch (error) {
    console.error('Error en validación de agentes:', error);
    res.status(500).json({ error: 'Error de validación interno' });
  }
};

/**
 * Middleware para logging de intentos sospechosos
 * Muestra en consola información COMPLETA del ataque con todos los detalles del usuario
 */
const logSecurityEvents = (req, res, next) => {
  try {
    // Interceptar el método res.json para loguear respuestas de error
    const originalJson = res.json;

    res.json = function(data) {
      if (res.statusCode >= 400 && data.error) {
        const timestamp = new Date();
        const errorType = res.locals.securityErrorType || _detectErrorType(data.error);
        const route = (req.originalUrl || req.url).split('?')[0];

        if (errorType === 'token_missing' && res.statusCode === 401 &&
            req.method === 'GET' && route === '/auth/recargar-storage') {
          console.info(`[INFO] Sesion no disponible: ${req.method} ${route} (${res.statusCode}, token_missing)`);
          return originalJson.call(this, data);
        }

        const severity = _calculateSeverity(errorType, res.statusCode);

        // Extraer datos del usuario desde el JWT decodificado
        // Los campos del JWT son: sub (Google ID), email, name, given_name, family_name, rol, rango, segmento
        const user = req.user;
        const userId      = user?.sub   || null;
        const userEmail   = user?.email || null;
        const userName    = user?.name  || (user?.given_name ? `${user.given_name} ${user.family_name || ''}`.trim() : null);
        const userRol     = user?.rol   || null;
        const userRango   = user?.rango !== undefined ? user.rango : null;
        const userSegmento = user?.segmento || null;

        // 🚨 INFORMACIÓN COMPLETA DEL ATAQUE/ERROR
        const logMessage = `
╔════════════════════════════════════════════════════════════════════════════╗
║                     🚨 EVENTO DE SEGURIDAD DETECTADO                      ║
╠════════════════════════════════════════════════════════════════════════════╣
║
║  📅 FECHA Y HORA
║  ├─ Timestamp: ${timestamp.toISOString()}
║  └─ Hora local: ${timestamp.toLocaleString('es-AR')}
║
║  👤 INFORMACIÓN DEL USUARIO
║  ├─ ID (Google sub): ${userId        || '❓ No autenticado'}
║  ├─ Email:           ${userEmail     || '❓ No autenticado'}
║  ├─ Nombre:          ${userName      || '❓ Desconocido'}
║  ├─ Rol:             ${userRol       || '❓ Desconocido'}
║  ├─ Rango:           ${userRango     !== null ? userRango : '❓ Desconocido'}
║  ├─ Segmento:        ${userSegmento  || '❓ Desconocido'}
║  └─ Estado:          ${user ? '✅ Autenticado' : '❌ Anónimo / Sin sesión'}
║
║  🌐 RED Y CONEXIÓN
║  ├─ IP: ${req.ip || req.connection.remoteAddress || '❓ Desconocida'}
║  ├─ User-Agent: ${req.get('user-agent') ? req.get('user-agent').substring(0, 60) + '...' : '❓ Desconocido'}
║  ├─ Origin: ${req.get('origin') || '❓ Desconocido'}
║  └─ Host: ${req.get('host') || '❓ Desconocido'}
║
║  🔴 ATAQUE/ERROR
║  ├─ Tipo: ${errorType.toUpperCase()} [${severity}]
║  ├─ Método HTTP: ${req.method}
║  ├─ Ruta: ${route}
║  ├─ Status Code: ${res.statusCode}
║  ├─ Mensaje Error: ${data.error}
║  └─ Detalles: ${data.details || 'N/A'}
║
║  📨 CAMPOS RECIBIDOS
║  ├─ Query: ${visibleControls(JSON.stringify(Object.keys(req.query || {}).slice(0, 50)).substring(0, 500))}
║  └─ Body: ${visibleControls(JSON.stringify(Object.keys(req.body || {}).slice(0, 50)).substring(0, 500))}
║
╚════════════════════════════════════════════════════════════════════════════╝
        `;

        console.log(logMessage);

        // 📧 Enviar notificación a mail/Slack/Discord (si está configurado)
        _notifySecurityEvent({
          timestamp: timestamp.toISOString(),
          errorType,
          severity,
          method: req.method,
          route,
          status: res.statusCode,
          user_id:       userId       || 'No autenticado',
          user_email:    userEmail    || 'No autenticado',
          user_name:     userName     || 'Desconocido',
          user_role:     userRol      || 'Desconocido',
          user_rango:    userRango    !== null ? userRango : 'Desconocido',
          user_segmento: userSegmento || 'Desconocido',
          ip:            req.ip || req.connection?.remoteAddress || 'Desconocida',
          user_agent:    req.get('user-agent') || 'Desconocido',
          origin:        req.get('origin') || 'Desconocido',
          error_message: data.error,
          error_details: data.details || data.detalle,
          context: {
            campos_body: Object.keys(req.body || {}).slice(0, 50).map(key => key.slice(0, 100)),
            parametros_query: Object.keys(req.query || {}).slice(0, 50).map(key => key.slice(0, 100)),
            servicio: typeof req.body?.servicio === 'string' ? req.body.servicio.slice(0, 80) : undefined,
            resultado: data.ticketCreado === true ? 'El ticket fue creado; la operación posterior falló.' : undefined,
            archivos_recibidos: [...(Array.isArray(req.files) ? req.files : []), ...(req.file ? [req.file] : [])]
              .map(file => ({ nombre: String(file.originalname || '').slice(0, 255), tipo_declarado: file.mimetype, tamano_bytes: file.size })),
            ...res.locals.securityContext
          }
        }).catch(err => console.error('⚠️ Error enviando notificación:', err));
      }
      return originalJson.call(this, data);
    };

    next();
  } catch (error) {
    console.error('Error en middleware de logging de seguridad:', error);
    next();
  }
};

/**
 * Detecta el tipo de error basado en el mensaje
 * @private
 */
const _detectErrorType = (errorMessage) => {
  const msg = errorMessage?.toLowerCase() || '';

  if (msg.includes('token') || msg.includes('jwt')) return 'token_error';
  if (msg.includes('script') || msg.includes('html') || msg.includes('xss')) return 'xss';
  if (msg.includes('sql') || msg.includes('injection') || msg.includes('drop') || msg.includes('select')) return 'sql_injection';
  if (msg.includes('email')) return 'email_injection';
  if (msg.includes('comando') || msg.includes('command')) return 'command_injection';
  if (msg.includes('parámetro') || msg.includes('parameter')) return 'invalid_parameter';
  if (msg.includes('validación') || msg.includes('validation')) return 'validation_error';
  if (msg.includes('autenticación') || msg.includes('authentication')) return 'auth_error';
  if (msg.includes('autorización') || msg.includes('authorization')) return 'authorization_error';

  return 'unknown_error';
};

/**
 * Calcula la severidad de un evento
 * @private
 */
const _calculateSeverity = (errorType, status) => {
  if (status >= 500) return '🔴 CRITICAL';
  if (status === 403) return '🟠 HIGH';
  if (errorType === 'sql_injection' || errorType === 'xss') return '🟠 HIGH';
  if (status >= 400) return '🟡 MEDIUM';
  return '🟢 LOW';
};

// Cooldown de alertas: evita enviar múltiples emails por el mismo evento repetido
// Clave: "ip:errorType" → timestamp del último envío
const _alertCooldowns = new Map();
const ALERT_COOLDOWN_MS = (parseInt(process.env.ALERT_COOLDOWN_MINUTES) || 5) * 60 * 1000;

// Tipos de error que NO generan email (comportamiento normal, no ataques)
const _NO_EMAIL_TYPES = new Set(['token_missing', 'token_invalid', 'token_expired', 'token_error']);

/**
 * Envía notificaciones de seguridad (mail/Slack/Discord)
 * Se ejecuta de forma asincrónica sin bloquear la respuesta
 * @private
 */
const _notifySecurityEvent = async (eventData) => {
  if (!notificationsAllowed()) {
    return;
  }

  // Nunca enviar email para tipos de error que son comportamiento normal
  if (_NO_EMAIL_TYPES.has(eventData.errorType)) {
    return;
  }

  // Cooldown: no enviar el mismo tipo de alerta para la misma IP más de una vez por período
  const cooldownKey = `${eventData.ip}:${eventData.errorType}`;
  const lastSent = _alertCooldowns.get(cooldownKey);
  const now = Date.now();
  if (lastSent && (now - lastSent) < ALERT_COOLDOWN_MS) {
    return;
  }
  _alertCooldowns.set(cooldownKey, now);

  // 📧 MAIL: Si está configurado en .env
  if (process.env.MAIL_ALERTS_ENABLED === 'true') {
    try {
      const htmlEvent = Object.fromEntries(
        Object.entries(eventData).filter(([key]) => key !== 'context').map(([key, value]) => [key, escapeHtml(value)])
      );
      const htmlContext = escapeHtml(defangLinks(JSON.stringify(eventData.context, null, 2)));
      const severityName = eventData.severity.split(' ').pop();
      const severityLabels = { CRITICAL: 'Crítica', HIGH: 'Alta', MEDIUM: 'Media', LOW: 'Baja' };
      const severityLabel = severityLabels[severityName] || 'Sin clasificar';
      const severityColors = {
        CRITICAL: ['#9b1c1c', '#fdf0ef'],
        HIGH: ['#9a4914', '#fff3e8'],
        MEDIUM: ['#78540e', '#faf4e5'],
        LOW: ['#24643f', '#edf7f0']
      };
      const [severityColor, severityBackground] = severityColors[severityName] || ['#626879', '#f5f3fb'];
      const rows = fields => fields.map(([label, value]) => `
        <tr>
          <td style="padding:8px 14px 8px 0;color:#626879;font-size:13px;line-height:1.5;vertical-align:top;width:135px;">${label}</td>
          <td style="padding:8px 0;color:#22203a;font-size:13px;line-height:1.5;vertical-align:top;word-break:break-word;">${value || 'No informado'}</td>
        </tr>`).join('');
      const eventRows = rows([
        ['Tipo', htmlEvent.errorType.toUpperCase()],
        ['Método', htmlEvent.method],
        ['Ruta', htmlEvent.route],
        ['Estado HTTP', htmlEvent.status],
        ['Mensaje', htmlEvent.error_message],
        ['Detalles', htmlEvent.error_details]
      ]);
      const userRows = rows([
        ['Correo', htmlEvent.user_email],
        ['Nombre', htmlEvent.user_name],
        ['ID de usuario', htmlEvent.user_id],
        ['Rol', htmlEvent.user_role],
        ['Rango', htmlEvent.user_rango],
        ['Segmento', htmlEvent.user_segmento],
        ['Sesión', eventData.user_id === 'No autenticado' ? 'Sin sesión' : 'Autenticada']
      ]);
      const networkRows = rows([
        ['IP de origen', htmlEvent.ip],
        ['User-Agent', htmlEvent.user_agent],
        ['Origin', htmlEvent.origin],
        ['Fecha y hora UTC', htmlEvent.timestamp]
      ]);
      await sendAlertMail({
        subject: `PULSO | Alerta de seguridad [${severityLabel.toUpperCase()}] - ${eventData.errorType.toUpperCase()}`,
        html: `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Alerta de seguridad | PULSO</title>
</head>
<body style="margin:0;padding:24px 12px;background:#f5f3fb;color:#22203a;font-family:'Trebuchet MS','Segoe UI',Arial,sans-serif;">
  <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;max-width:640px;margin:0 auto;border-collapse:separate;">
    <tr>
      <td style="padding:20px 28px;background:#3d0075;border-radius:12px 12px 0 0;">
        <p style="margin:0;color:#ffffff;font-size:19px;font-weight:bold;letter-spacing:2px;">PULSO</p>
        <p style="margin:5px 0 0;color:#ddd0ee;font-size:11px;letter-spacing:1px;text-transform:uppercase;">Seguridad y monitoreo</p>
      </td>
    </tr>
    <tr>
      <td style="padding:30px 28px;background:#ffffff;border-right:1px solid #e9e3f2;border-left:1px solid #e9e3f2;">
        <p style="margin:0 0 8px;color:#5213a3;font-size:11px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;">Notificación de seguridad</p>
        <h1 style="margin:0;color:#22203a;font-size:25px;line-height:1.25;">Evento para revisar</h1>
        <p style="margin:10px 0 20px;color:#626879;font-size:14px;line-height:1.55;">Una solicitud devolvió un error. Revisá los detalles para determinar si requiere atención.</p>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:separate;background:#f8f6fc;border:1px solid #e9e3f2;border-radius:8px;">
          <tr>
            <td style="padding:15px 16px;vertical-align:top;">
              <p style="margin:0 0 5px;color:#626879;font-size:11px;font-weight:bold;text-transform:uppercase;">Tipo de evento</p>
              <p style="margin:0;color:#22203a;font-size:14px;font-weight:bold;word-break:break-word;">${htmlEvent.errorType.toUpperCase()}</p>
            </td>
            <td style="padding:15px 16px;vertical-align:top;text-align:right;">
              <p style="margin:0 0 5px;color:#626879;font-size:11px;font-weight:bold;text-transform:uppercase;">Severidad</p>
              <span style="display:inline-block;padding:4px 9px;border-radius:4px;color:${severityColor};background:${severityBackground};font-size:12px;font-weight:bold;">${severityLabel}</span>
            </td>
          </tr>
        </table>

        <h2 style="margin:28px 0 8px;color:#22203a;font-size:16px;">Detalles del evento</h2>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">${eventRows}</table>

        <h2 style="margin:28px 0 8px;color:#22203a;font-size:16px;">Contexto de investigación</h2>
        <p style="margin:0 0 12px;color:#626879;font-size:13px;line-height:1.55;">Una coincidencia no confirma un ataque. El valor rechazado y la coincidencia se muestran en hexadecimal UTF-8. Otros enlaces se modifican con [:] y [.].</p>
        <pre style="margin:0;padding:16px;background:#f8f6fc;border:1px solid #e9e3f2;border-radius:8px;color:#403b50;font:12px/1.6 'Courier New',monospace;white-space:pre-wrap;word-break:break-all;overflow-wrap:anywhere;">${htmlContext}</pre>

        <h2 style="margin:28px 0 8px;color:#22203a;font-size:16px;">Usuario</h2>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">${userRows}</table>

        <h2 style="margin:28px 0 8px;color:#22203a;font-size:16px;">Conexión y fecha</h2>
        <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">${networkRows}</table>
      </td>
    </tr>
    <tr>
      <td style="padding:18px 28px;background:#faf9fc;border:1px solid #e9e3f2;border-radius:0 0 12px 12px;color:#626879;font-size:12px;line-height:1.6;">
        <strong style="color:#403b50;">PULSO VAM</strong><br>
        Notificación automática. La información puede contener datos sensibles.
      </td>
    </tr>
  </table>
</body>
</html>`
      });

      console.log('✅ Notificación de seguridad enviada por EMAIL');
    } catch (error) {
      console.error('❌ Error enviando email de alerta:', error.message);
    }
  }

  // 🔔 SLACK: Si está configurado en .env
  if (process.env.SLACK_WEBHOOK_URL) {
    try {
      const fetch = require('node-fetch');
      await fetch(process.env.SLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `🚨 ALERTA DE SEGURIDAD [${eventData.severity}]`,
          attachments: [{
            color: eventData.severity === '🔴 CRITICAL' ? 'danger' : eventData.severity === '🟠 HIGH' ? 'warning' : 'good',
            fields: [
              { title: 'Tipo', value: eventData.errorType, short: true },
              { title: 'Usuario', value: eventData.user_email, short: true },
              { title: 'Ruta', value: eventData.route, short: true },
              { title: 'IP', value: eventData.ip, short: true },
              { title: 'Fecha', value: eventData.timestamp, short: false },
              { title: 'Mensaje', value: eventData.error_message, short: false }
            ]
          }]
        })
      });

      console.log('✅ Notificación de seguridad enviada a SLACK');
    } catch (error) {
      console.error('❌ Error enviando alerta a Slack:', error.message);
    }
  }

  // 🎮 DISCORD: Si está configurado en .env
  if (process.env.DISCORD_WEBHOOK_URL) {
    try {
      const fetch = require('node-fetch');
      const colorMap = {
        '🔴 CRITICAL': 16711680, // Rojo
        '🟠 HIGH': 16760832,     // Naranja
        '🟡 MEDIUM': 16776960,   // Amarillo
        '🟢 LOW': 65280           // Verde
      };

      await fetch(process.env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeds: [{
            title: `🚨 ALERTA DE SEGURIDAD [${eventData.severity}]`,
            description: `**Tipo:** ${eventData.errorType}\n**Usuario:** ${eventData.user_email}\n**Ruta:** ${eventData.route}`,
            color: colorMap[eventData.severity] || 16711680,
            fields: [
              { name: 'Método', value: eventData.method, inline: true },
              { name: 'Status', value: `${eventData.status}`, inline: true },
              { name: 'IP', value: eventData.ip, inline: true },
              { name: 'Rol', value: eventData.user_role, inline: true },
              { name: 'Mensaje', value: eventData.error_message },
              { name: 'Detalles', value: eventData.error_details || 'N/A' }
            ],
            timestamp: new Date().toISOString()
          }]
        })
      });

      console.log('✅ Notificación de seguridad enviada a DISCORD');
    } catch (error) {
      console.error('❌ Error enviando alerta a Discord:', error.message);
    }
  }
};

module.exports = {
  validateQueryParams,
  validateRequestBody,
  validateFrancoExchange,
  validateEmailRangoRequest,
  validateAgentesRequest,
  logSecurityEvents
};
