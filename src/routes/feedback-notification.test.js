const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const nodemailer = require('nodemailer');

const savedEnv = Object.fromEntries(
  ['NODE_ENV', 'RENDER', 'MAIL_ALERTS_ENABLED', 'MAIL_ALERTS_TO', 'MAIL_FROM'].map(key => [key, process.env[key]])
);
const originalCreateTransport = nodemailer.createTransport;
const databasePath = require.resolve('../config/database');
const originalDatabase = require.cache[databasePath];
let databaseResult = { data: null, error: null };
let calls = [];
let emails = [];
let mailError;

nodemailer.createTransport = () => ({
  sendMail: async message => {
    if (mailError) throw mailError;
    emails.push(message);
  }
});
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { supabase: { rpc: async (name, params) => {
    calls.push({ name, params });
    return databaseResult;
  } } }
};
const router = require('./metricas.routes');
if (originalDatabase) require.cache[databasePath] = originalDatabase;
else delete require.cache[databasePath];

const feedback = {
  tipo: 'recomendacion',
  mensaje: 'Primera línea\n<script>alert("hola")</script>',
  userName: 'Ana & Luis',
  userEmail: 'ana@example.com',
  userRole: 'Líder',
  fecha: '2026-12-04T12:00:00.000Z'
};
let server;
let base;

before(async () => {
  const app = express();
  app.use(express.json(), router);
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise(resolve => server.close(resolve));
  nodemailer.createTransport = originalCreateTransport;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function sendFeedback() {
  return fetch(`${base}/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(feedback)
  });
}

test('feedback notifications follow security mail settings and preserve the save response', async () => {
  process.env.MAIL_ALERTS_ENABLED = 'true';
  process.env.MAIL_ALERTS_TO = 'seguridad@example.com';
  process.env.MAIL_FROM = 'pulso@example.com';
  delete process.env.NODE_ENV;
  delete process.env.RENDER;

  assert.equal((await sendFeedback()).status, 200);
  assert.equal(emails.length, 0);
  assert.deepEqual(calls[0], { name: 'set_feedback', params: { json_datos: feedback } });

  process.env.NODE_ENV = 'development';
  assert.equal((await sendFeedback()).status, 200);
  assert.equal(emails.length, 0);

  process.env.RENDER = 'true';
  assert.equal((await sendFeedback()).status, 200);
  assert.equal((await sendFeedback()).status, 200);
  assert.equal(emails.length, 2);
  const message = emails[0];
  assert.equal(message.from, 'pulso@example.com');
  assert.equal(message.to, 'seguridad@example.com');
  assert.equal(message.cc, 'fabrizio.zambanini@konecta.com');
  assert.match(message.subject, /Recomendación/);
  for (const value of ['Ana &amp; Luis', 'ana@example.com', 'Líder', feedback.fecha, 'Primera línea<br>&lt;script&gt;']) {
    assert.ok(message.html.includes(value), value);
  }
  assert.ok(!message.html.includes('<script>'));
  assert.ok(message.text.includes(feedback.mensaje));

  process.env.MAIL_ALERTS_ENABLED = 'false';
  assert.equal((await sendFeedback()).status, 200);
  assert.equal(emails.length, 2);

  delete process.env.RENDER;
  process.env.NODE_ENV = 'production';
  process.env.MAIL_ALERTS_ENABLED = 'true';
  assert.equal((await sendFeedback()).status, 200);
  assert.equal(emails.length, 3);
});

test('failed database writes do not send email; mail failures do not undo saved feedback', async () => {
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  try {
    const count = emails.length;
    databaseResult = { data: null, error: { message: 'database failed' } };
    assert.equal((await sendFeedback()).status, 500);
    assert.equal(emails.length, count);

    databaseResult = { data: null, error: null };
    mailError = new Error('SMTP failed');
    const response = await sendFeedback();
    assert.equal(response.status, 200);
    assert.equal(await response.json(), null);
    assert.ok(errors.some(args => args[0] === 'Error enviando notificación de feedback:' && args[1] === mailError));
  } finally {
    console.error = originalError;
  }
});
