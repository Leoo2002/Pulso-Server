const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'security-logging-test-secret';
process.env.MAIL_ALERTS_ENABLED = 'false';
process.env.SLACK_WEBHOOK_URL = '';
process.env.DISCORD_WEBHOOK_URL = '';
const databasePath = require.resolve('../config/database');
const servicePath = require.resolve('../services/auth.service');
const originalDatabase = require.cache[databasePath];
const originalService = require.cache[servicePath];
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { supabase: {} }
};
require.cache[servicePath] = {
  id: servicePath, filename: servicePath, loaded: true,
  exports: { verifyGoogleToken: async () => ({}) }
};
const authRoutes = require('../routes/auth.routes');
if (originalDatabase) require.cache[databasePath] = originalDatabase;
else delete require.cache[databasePath];
if (originalService) require.cache[servicePath] = originalService;
else delete require.cache[servicePath];

const jwtValidation = require('./jwt-validation');
const authMiddleware = require('./auth');
const { logSecurityEvents, validateRequestBody, validateQueryParams } = require('./security-validation.middleware');
const { requireTicketeraAccess } = require('./ticketera-access');

let server;
let base;
before(async () => {
  const app = express();
  app.set('trust proxy', true);
  app.use(cookieParser(), express.json(), logSecurityEvents);
  app.post('/validation-body', validateRequestBody, (_req, res) => res.json({ ok: true }));
  app.get('/validation-query', validateQueryParams, (_req, res) => res.json({ ok: true }));
  app.use('/api', jwtValidation);
  app.use('/auth/recargar-storage', jwtValidation);
  app.use('/auth/validar-acceso', jwtValidation);
  app.use('/auth', authRoutes);
  app.get('/api/protected', (req, res) => res.json({ ok: true }));
  app.get('/api/ticketera/:ticketera', (req, res, next) =>
    requireTicketeraAccess(req.params.ticketera)(req, res, next),
  (req, res) => res.json({ ok: true }));
  app.get('/role', authMiddleware([1]), (req, res) => res.json({ ok: true }));
  app.get('/generic', (req, res) => res.status(401).json({ error: 'Error al crear el token' }));
  app.get('/notification/:kind', (req, res) => res.status(400).json({
    error: req.params.kind === 'xss' ? 'script detectado' : 'validación fallida'
  }));
  server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });

async function request(path, token) {
  const messages = [];
  const original = {};
  for (const method of ['log', 'info', 'warn', 'error']) {
    original[method] = console[method];
    console[method] = (...args) => messages.push({ method, text: args.join(' ') });
  }
  try {
    const response = await fetch(`${base}${path}`, {
      headers: token ? { Cookie: `login-jwt=${token}` } : {}
    });
    return { status: response.status, body: await response.json(), messages };
  } finally {
    for (const method of Object.keys(original)) console[method] = original[method];
  }
}

function event(result) {
  const events = result.messages.filter(({ text }) => text.includes('EVENTO DE SEGURIDAD DETECTADO'));
  assert.equal(events.length, 1);
  return events[0].text;
}

function evidenceValue(email) {
  const match = email.html.match(/valor_hex&quot;: &quot;([0-9a-f]*)&quot;/);
  assert.ok(match, 'Expected hexadecimal evidence in email');
  return Buffer.from(match[1], 'hex').toString('utf8');
}

test('session recovery without a cookie is informational and returns 401', async () => {
  const result = await request('/auth/recargar-storage?example=secret');
  assert.equal(result.status, 401);
  assert.deepEqual(result.body, { error: 'Token no brindado' });
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].method, 'info');
  assert.match(result.messages[0].text, /GET \/auth\/recargar-storage \(401, token_missing\)/);
  assert.doesNotMatch(result.messages[0].text, /secret|ATAQUE|TOKEN_EXPIRED/);
});

for (const [label, token, type] of [
  ['expired', jwt.sign({ sub: 'user' }, process.env.JWT_SECRET, { expiresIn: -10 }), 'TOKEN_EXPIRED'],
  ['invalid', 'not-a-jwt', 'TOKEN_INVALID']
]) {
  test(`session recovery classifies an ${label} token and returns 401`, async () => {
    const result = await request('/auth/recargar-storage?example=secret', token);
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { error: 'Token no válido' });
    const log = event(result);
    assert.match(log, new RegExp(`Tipo: ${type} `));
    assert.match(log, /Ruta: \/auth\/recargar-storage\b/);
  });

  test(`global JWT middleware classifies an ${label} token`, async () => {
    const result = await request('/api/protected', token);
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { error: 'Token no válido' });
    assert.match(event(result), new RegExp(`Tipo: ${type} `));
  });

  test(`role middleware classifies an ${label} token`, async () => {
    const result = await request('/role', token);
    assert.equal(result.status, 401);
    assert.deepEqual(result.body, { error: 'Token inválido o expirado' });
    assert.match(event(result), new RegExp(`Tipo: ${type} `));
  });
}

test('missing tokens on other protected routes remain security events', async () => {
  for (const [path, status, message] of [
    ['/api/protected', 401, 'Token no brindado'],
    ['/role', 401, 'No autorizado: token faltante']
  ]) {
    const result = await request(path);
    assert.equal(result.status, status);
    assert.deepEqual(result.body, { error: message });
    assert.match(event(result), /Tipo: TOKEN_MISSING /);
  }
});

test('JWT validation cannot be bypassed through mounted root or public-looking paths', async () => {
  for (const path of ['/api/', '/api/auth/login', '/api/logok/inicio', '/auth/validar-acceso?view=inicio']) {
    const result = await request(path);
    assert.equal(result.status, 401, path);
    assert.deepEqual(result.body, { error: 'Token no brindado' });
    assert.match(event(result), /Tipo: TOKEN_MISSING /);
  }
});

test('valid tokens without the required role still receive 403', async () => {
  const token = jwt.sign({ sub: 'user', rango: 2 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const result = await request('/role', token);
  assert.equal(result.status, 403);
  assert.deepEqual(result.body, { error: 'Acceso denegado: permiso insuficiente' });
});

test('generic token errors are not assumed to be expired', async () => {
  const result = await request('/generic');
  assert.equal(result.status, 401);
  assert.match(event(result), /Tipo: TOKEN_ERROR /);
});

test('security logs do not include rejected query values', async () => {
  const result = await request(`/validation-query?dato=${encodeURIComponent('<confidential-value>')}`);
  assert.equal(result.status, 400);
  assert.doesNotMatch(result.messages.map(message => message.text).join('\n'), /confidential-value/);
});

for (const [ticketera, otherTool] of [
  ['ONBOARDING', { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }],
  ['VENTAS', { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }],
  ['DEGRA', { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }]
]) {
  test(`denied ${ticketera} access is an authorization event, not an unknown error`, async () => {
    const token = jwt.sign({
      sub: 'user', email: 'bo@example.com', rol: 'BO', rango: 5,
      herramientas: [otherTool]
    }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const result = await request(`/api/ticketera/${ticketera}`, token);
    assert.equal(result.status, 403);
    assert.deepEqual(result.body, { error: 'No tienes permisos para acceder a esta ticketera.' });
    const log = event(result);
    assert.match(log, /Tipo: AUTHORIZATION_ERROR /);
    assert.match(log, /HIGH/);
    assert.doesNotMatch(log, /UNKNOWN_ERROR/);
  });
}

test('a valid cookie still restores the session and grants protected access', async () => {
  const token = jwt.sign({ sub: 'user', rango: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  for (const path of ['/auth/recargar-storage', '/api/protected', '/role']) {
    const result = await request(path, token);
    assert.equal(result.status, 200);
    assert.ok(!result.messages.some(({ text }) => text.includes('EVENTO DE SEGURIDAD DETECTADO')));
  }
});

test('security notifications are suppressed locally and emails include a copy in deployments', async () => {
  const nodemailer = require('nodemailer');
  const originalCreateTransport = nodemailer.createTransport;
  const savedEnv = Object.fromEntries(
    ['NODE_ENV', 'RENDER', 'MAIL_ALERTS_ENABLED'].map(key => [key, process.env[key]])
  );
  const emails = [];
  nodemailer.createTransport = () => ({
    sendMail: async (message) => { emails.push(message); }
  });
  process.env.MAIL_ALERTS_ENABLED = 'true';

  try {
    delete process.env.NODE_ENV;
    delete process.env.RENDER;
    const local = await request('/notification/xss');
    assert.equal(local.status, 400);
    assert.match(event(local), /Tipo: XSS /);
    assert.equal(emails.length, 0);

    process.env.NODE_ENV = 'development';
    await request('/notification/xss');
    assert.equal(emails.length, 0);

    process.env.RENDER = 'true';
    await request('/notification/xss');
    assert.equal(emails.length, 1);
    assert.equal(emails[0].cc, 'fabrizio.zambanini@konecta.com');
    assert.equal(emails[0].subject, 'PULSO | Alerta de seguridad [ALTA] - XSS');
    assert.match(emails[0].html, /Evento para revisar/);
    assert.match(emails[0].html, /Contexto de investigación/);
    assert.doesNotMatch(emails[0].subject + emails[0].html, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(emails[0].html, /<(?:script|img|link)\b/i);

    delete process.env.RENDER;
    process.env.NODE_ENV = 'production';
    await request('/notification/validation');
    assert.equal(emails.length, 2);
    assert.equal(emails[1].cc, 'fabrizio.zambanini@konecta.com');

    const bodyResponse = await fetch(`${base}/validation-body`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.1',
        Origin: '<img src=x onerror=alert(1)>'
      },
      body: JSON.stringify({ observacion: '<script>alert("x")</script>', password: 'secret-password' })
    });
    assert.equal(bodyResponse.status, 400);
    assert.equal(emails.length, 3);
    assert.match(emails[2].html, /entrada_rechazada/);
    assert.match(emails[2].html, /observacion/);
    assert.equal(evidenceValue(emails[2]), '<script>alert("x")</script>');
    assert.match(emails[2].html, /coincidencia_hex/);
    assert.match(emails[2].html, /HTML\/JavaScript/);
    assert.match(emails[2].html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(emails[2].html, /script&gt;alert|<script>|<img src=x|secret-password/);

    const queryResponse = await fetch(`${base}/validation-query?token=%3Csecret%3E`, {
      headers: { 'X-Forwarded-For': '192.0.2.2' }
    });
    assert.equal(queryResponse.status, 400);
    assert.equal(emails.length, 4);
    assert.match(emails[3].html, /No incluido/);
    assert.doesNotMatch(emails[3].html, /secret/);

    const sqlResponse = await fetch(`${base}/validation-body`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.3' },
      body: JSON.stringify({ observacion: 'cliente solicita SELECT del servicio' })
    });
    assert.equal(sqlResponse.status, 400);
    assert.equal(emails.length, 5);
    assert.equal(evidenceValue(emails[4]), 'cliente solicita SELECT del servicio');
    assert.doesNotMatch(emails[4].html, /cliente solicita SELECT del servicio/);
    assert.match(emails[4].html, /SQL/);

    const longQuery = await fetch(`${base}/validation-query?dato=${encodeURIComponent('<' + 'a'.repeat(1200))}`, {
      headers: { 'X-Forwarded-For': '192.0.2.4' }
    });
    assert.equal(longQuery.status, 400);
    assert.equal(emails.length, 6);
    assert.match(emails[5].html, /valor_truncado&#39;|valor_truncado&quot;/);
    assert.match(emails[5].html, /: true/);
    assert.equal(evidenceValue(emails[5]), '<' + 'a'.repeat(999));

    const unsafeResponse = await fetch(`${base}/validation-body`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.5' },
      body: JSON.stringify({ observacion: '<img src=x onerror=alert(1)> https://evil.example/ \u202eevil' })
    });
    assert.equal(unsafeResponse.status, 400);
    assert.equal(emails.length, 7);
    assert.equal(evidenceValue(emails[6]), '<img src=x onerror=alert(1)> https://evil.example/ \u202eevil');
    assert.doesNotMatch(emails[6].html, /<img src=x|https:\/\/evil\.example|\u202e/);
    assert.doesNotMatch(emails[6].html, /&lt;img src=x|evil\[.\]example|\\u202e/);

    const unicodeQuery = await fetch(`${base}/validation-query?dato=${encodeURIComponent('<' + 'a'.repeat(998) + '😀')}`, {
      headers: { 'X-Forwarded-For': '192.0.2.6' }
    });
    assert.equal(unicodeQuery.status, 400);
    assert.equal(emails.length, 8);
    assert.equal(evidenceValue(emails[7]), '<' + 'a'.repeat(998));
    assert.match(emails[7].html, /valor_truncado&quot;: true/);
  } finally {
    nodemailer.createTransport = originalCreateTransport;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
