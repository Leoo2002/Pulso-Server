const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { logSecurityEvents } = require('../middlewares/security-validation.middleware');
const jwtValidation = require('../middlewares/jwt-validation');

const databasePath = require.resolve('../config/database');
const originalDatabase = require.cache[databasePath];
let uploads;
let inserts;
let removed;
let deleted;
let failInsert;
let failCleanup;
let caseType;
let caseReg;
let listedTickets;
let signedPaths;
let creations;
let allowDegra;
let createdPayloads;
const client = {
  rpc: async (name, params) => {
    if (name === 'crear_ticket_ticketera') {
      creations++;
      createdPayloads.push(params);
      return { data: { caso_id: 1, id_tck: 'TEST-1' }, error: null };
    }
    if (['obtener_tickets', 'obtener_tickets_ticketera'].includes(name)) {
      return { data: listedTickets, error: null };
    }
    throw new Error(`Unexpected RPC ${name}`);
  },
  schema() { return this; },
  from(table) {
    let record;
    return {
      select() { return this; },
      eq() { return this; },
      maybeSingle: async () => ({
        data: table === 'lideres'
          ? { nombre: 'Lider', dni_lider: 12345678 }
          : { id: 1, id_tck: 'TEST-1', tipo_ticketera: caseType, tipo_reg: caseReg },
        error: null
      }),
      then(resolve) { return Promise.resolve({ data: [], error: null }).then(resolve); },
      insert(data) {
        record = data;
        inserts.push({ table, data });
        return this;
      },
      single: async () => ({ data: record, error: failInsert ? new Error('Insert failed') : null }),
      delete() { return this; },
      in(_column, paths) {
        deleted.push(...paths);
        return failCleanup ? Promise.reject(new Error('Cleanup unavailable')) : Promise.resolve({ error: null });
      }
    };
  },
  storage: {
    from(bucket) {
      return {
        upload: async (path, buffer, options) => {
          uploads.push({ bucket, path, buffer, options });
          return { error: null };
        },
        createSignedUrl: async (path, expiresIn) => {
          signedPaths.push({ bucket, path, expiresIn });
          return { data: { signedUrl: `https://signed.example/${path}` }, error: null };
        },
        remove: async (paths) => { removed.push(...paths); return { error: null }; }
      };
    }
  }
};
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { supabase: client }
};
const ticketera = require('./ticketera.routes');
const tickets = require('./tickets.routes');
const degraTicketera = require('./degra-ticketera.routes');
if (originalDatabase) require.cache[databasePath] = originalDatabase;
else delete require.cache[databasePath];

let server;
let base;
let image;
before(async () => {
  image = await sharp({
    create: { width: 2400, height: 1600, channels: 3, background: '#6040a0' }
  }).png().toBuffer();
  const app = express();
  app.set('trust proxy', true);
  app.use(cookieParser(), express.json(), logSecurityEvents);
  app.use('/api', jwtValidation, ticketera, tickets, degraTicketera);
  app.use((req, _res, next) => {
    req.user = { sub: req.get('x-test-user') || 'fixture-user', rango: 5, email: 'test@example.com', name: 'Usuario Test', herramientas: [
      { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' },
      { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }
    ] };
    if (allowDegra) req.user.herramientas.push({ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' });
    next();
  });
  app.use(ticketera, tickets, degraTicketera);
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => new Promise(resolve => server.close(resolve)));
beforeEach(() => {
  uploads = [];
  inserts = [];
  removed = [];
  deleted = [];
  failInsert = false;
  failCleanup = false;
  caseType = 3;
  caseReg = 'TICKET';
  listedTickets = [];
  signedPaths = [];
  creations = 0;
  createdPayloads = [];
  allowDegra = false;
});

async function post(route, images = [image], options = {}) {
  const form = new FormData();
  const fields = route === '/tickets' ? {
    type: 'ticket', userCode: 'U123456', leaderDni: '12345678',
    incidentDate: '2026-10-28', channel: 'digital',
    customerType: 'movil', customerDni: '12345678', motive: 'delivery'
  } : {
    servicio: options.servicio || (caseType === 2 ? 'VENTAS' : caseReg === 'ITRACKER' ? 'IT' : 'ONBOARDING'),
    ticket: JSON.stringify(options.ticket || (caseType === 2 ? {
      usuario_teco: 'U123456', nombre: 'Agente', lider: 'Lider', canal: 'Digital',
      tipo_venta: 'Hogar', motivo: 'App', submotivo: 'Test', numero_gestion: '12345',
      dni_cliente: '12345678', telefono_contacto: '1122334455', comentario_carga: 'Test'
    } : {}))
  };
  if (options.extraFields) Object.assign(fields, options.extraFields);
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  for (const buffer of images) {
    form.append(route === '/tickets' ? 'images' : 'imagenes',
      new Blob([buffer], { type: options.type || 'image/png' }), options.name || 'captura.png');
  }
  return fetch(`${base}${route}`, {
    method: 'POST', body: form,
    headers: {
      ...(options.ip ? { 'X-Forwarded-For': options.ip } : {}),
      ...(options.user ? { 'X-Test-User': options.user } : {}),
      ...(options.token ? { Cookie: `login-jwt=${options.token}` } : {})
    }
  });
}

const salesTicket = {
  usuario_teco: 'U123456', nombre: 'Agente', lider: 'Lider', canal: 'Digital',
  tipo_venta: 'Hogar', motivo: 'App', submotivo: 'Test', numero_gestion: '12345',
  dni_cliente: '12345678', telefono_contacto: '1122334455', comentario_carga: 'Consulta de cliente'
};
const degraTicket = {
  canal: 'Digital', usuario: 'U123456', nombre: 'Agente', requiere_contacto: 'true',
  lider: 'Lider', site_ubicacion: 'Chaco', especialidad: 'Abonos',
  telefono_contacto: '1122334455', email_cliente: 'cliente@example.com',
  dni_cliente: '12345678', numero_cuenta: '123456789', tipo_reclamo_circuito: 'TICKET',
  motivo_principal: 'Pagos y Suspensiones',
  submotivo: 'Inconvenientes con un pago / Pago no acreditado',
  linea_msisdn: '1122334455', detalle_observacion: 'Consulta de cliente'
};

async function postJson(route, body) {
  return fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('all ticketera types preserve suspicious and ordinary text, including nested fields', async () => {
  allowDegra = true;
  for (const [servicio, ticket, field] of [
    ['ONBOARDING', { comentario: 'Consulta normal' }, 'comentario'],
    ['IT', { observacion_inicial: 'Consulta normal' }, 'observacion_inicial'],
    ['VENTAS', salesTicket, 'comentario_carga'],
    ['DEGRA', degraTicket, 'detalle_observacion']
  ]) {
    const suspicious = await postJson('/crearTicketera', {
      servicio, ticket: { ...ticket, [field]: 'SELECT 1' }
    });
    assert.equal(suspicious.status, 201, servicio);
    assert.equal(createdPayloads.at(-1).p_ticket[field], 'SELECT 1');

    const accepted = await postJson('/crearTicketera', { servicio, ticket });
    assert.equal(accepted.status, 201, servicio);
  }
  const nested = await postJson('/crearTicketera', {
    servicio: 'ONBOARDING', ticket: { observaciones: [{ contenido: '<script>alert(1)</script>' }] }
  });
  assert.equal(nested.status, 201);
  assert.equal(createdPayloads.at(-1).p_ticket.observaciones[0].contenido, '<script>alert(1)</script>');
});

test('multipart ticket creation preserves text and stores the image', async () => {
  caseType = 2;
  const response = await post('/crearTicketera', [image], {
    servicio: 'VENTAS', ticket: { ...salesTicket, nombre: 'SELECT 1' }
  });
  assert.equal(response.status, 201);
  assert.equal(createdPayloads[0].p_ticket.nombre, 'SELECT 1');
  assert.equal(creations, 1);
  assert.equal(uploads.length, 1);
});

test('legacy creation routes preserve suspicious ticket text', async () => {
  allowDegra = true;
  for (const [route, body] of [
    ['/crearTicketeraTicket', { ticket: { comentario: 'SELECT 1' } }],
    ['/crearTicketeraTicketVentas', { ticket: { ...salesTicket, comentario_carga: 'SELECT 1' } }],
    ['/crearTicketeraTicketDegra', { ticket: { ...degraTicket, detalle_observacion: 'SELECT 1' } }],
    ['/crearIT', { it: { comentario: 'SELECT 1' } }]
  ]) {
    const response = await postJson(route, body);
    assert.equal(response.status, 201, route);
  }
  const uploaded = await post('/tickets', [image], { extraFields: { comment: 'SELECT 1' } });
  assert.equal(uploaded.status, 201);
  assert.equal(inserts.at(-1).data.comment, 'SELECT 1');
  assert.equal(uploads.length, 1);
});

for (const route of ['/crearTicketera', '/tickets']) {
  test(`${route}: uploads one optimized file and records its actual MIME type and size`, async () => {
    const response = await post(route);
    assert.equal(response.status, 201, await response.text());
    assert.equal(uploads.length, 1);
    const upload = uploads[0];
    assert.match(upload.path, /\.webp$/);
    assert.equal(upload.options.contentType, 'image/webp');
    assert.equal(upload.options.upsert, false);
    assert.ok(upload.buffer.length < image.length);
    assert.equal((await sharp(upload.buffer).metadata()).width, 1920);
    const record = inserts[0].data;
    if (route === '/tickets') {
      assert.equal(record.attachments.length, 1);
      assert.equal(record.attachments[0].contentType, 'image/webp');
      assert.equal(record.attachments[0].size, upload.buffer.length);
      assert.equal(record.attachments[0].name, 'captura.webp');
      assert.equal(record.attachments[0].path, upload.path);
    } else {
      assert.equal(record.tipo_mime, 'image/webp');
      assert.equal(record.tamano_bytes, upload.buffer.length);
      assert.equal(record.ruta_archivo, upload.path);
      assert.equal(record.nombre_original, 'captura.png');
    }
  });

  test(`${route}: rejects a corrupted later attachment before uploading any files`, async () => {
    const corrupt = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const response = await post(route, [image, corrupt]);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /No se pudo leer la imagen/);
    assert.equal(uploads.length, 0);
    assert.equal(inserts.length, 0);
  });

  test(`${route}: rolls back optimized objects if metadata persistence fails`, async () => {
    failInsert = true;
    const response = await post(route);
    assert.equal(response.status, 500);
    assert.equal(uploads.length, 1);
    assert.deepEqual(removed, [uploads[0].path]);
    if (route === '/crearTicketera') {
      assert.deepEqual(deleted, removed);
      const body = await response.json();
      assert.equal(body.ticketCreado, true);
      assert.equal(body.caso_id, 1);
    }
  });
}

test('Ventas and ITracker PNG inputs remain supported even when stored as WebP', async () => {
  for (const [tipo, registro] of [[2, 'TICKET'], [3, 'ITRACKER']]) {
    caseType = tipo;
    caseReg = registro;
    const response = await post('/crearTicketera');
    assert.equal(response.status, 201, await response.text());
    assert.equal(uploads.at(-1).options.contentType, 'image/webp');
  }
});

test('legacy ticket uploads accept an allowed MIME mismatch and store the re-encoded image', async () => {
  const marker = Buffer.from('PULSO_TEST_TRAILING_PAYLOAD');
  const jpeg = await sharp({
    create: { width: 10, height: 12, channels: 3, background: 'white' }
  }).jpeg().toBuffer();
  const response = await post('/tickets', [Buffer.concat([jpeg, marker])]);
  assert.equal(response.status, 201);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].buffer.includes(marker), false);
  assert.equal(`image/${(await sharp(uploads[0].buffer).metadata()).format}`, uploads[0].options.contentType);
});

test('accepts JPEG/PNG mismatches but rejects disguised WebP in restricted ticket types', async () => {
  const source = sharp({ create: { width: 10, height: 12, channels: 3, background: 'white' } });
  const jpeg = await source.clone().jpeg().toBuffer();
  const webp = await source.clone().webp().toBuffer();
  for (const [service, type, ticket] of [
    ['VENTAS', 2, salesTicket],
    ['IT', 3, {}]
  ]) {
    caseType = type;
    const accepted = await post('/crearTicketera', [jpeg], { servicio: service, ticket });
    assert.equal(accepted.status, 201, service);
    const upload = uploads.at(-1);
    assert.equal(`image/${(await sharp(upload.buffer).metadata()).format}`, upload.options.contentType);

    const generic = await post('/crearTicketera', [jpeg], {
      servicio: service, ticket, type: 'application/octet-stream'
    });
    assert.equal(generic.status, 201, service);
    const previousCreations = creations;
    const previousUploads = uploads.length;
    for (const declared of ['image/png', 'application/octet-stream']) {
      const rejected = await post('/crearTicketera', [webp], { servicio: service, ticket, type: declared });
      assert.equal(rejected.status, 400, service);
      assert.deepEqual(await rejected.json(), { error: 'El formato real de la imagen no está permitido.' });
    }
    assert.equal(creations, previousCreations);
    assert.equal(uploads.length, previousUploads);
  }

  const legacyIt = await post('/tickets', [webp], {
    extraFields: {
      type: 'itracker', itType: 'etracker', itMotive: 'Smarthome', contactPhone: '1122334455',
      customerEmail: 'customer@example.com', subject: 'Problema', category: 'Soporte',
      priority: 'media', description: 'Detalle del problema'
    }
  });
  assert.equal(legacyIt.status, 400);
  assert.deepEqual(await legacyIt.json(), { error: 'El formato real de la imagen no está permitido.' });
});

test('image mismatch warning includes verified JWT identity and route without the filename', async () => {
  const savedSecret = process.env.JWT_SECRET;
  const originalWarn = console.warn;
  const warnings = [];
  process.env.JWT_SECRET = 'image-warning-test-secret';
  console.warn = (...args) => warnings.push(args);
  try {
    const token = jwt.sign({
      sub: 'warning-user', email: 'warning@example.com', name: 'Usuario Test', rango: 5,
      herramientas: [{ id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }]
    }, process.env.JWT_SECRET);
    const jpeg = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'white' } }).jpeg().toBuffer();
    const response = await post('/api/crearTicketera', [jpeg], { token, name: 'private-name.png' });
    assert.equal(response.status, 201);
    assert.equal(warnings.length, 1);
    assert.deepEqual(JSON.parse(warnings[0][1]), {
      ruta: '/api/crearTicketera',
      usuario_id: 'warning-user',
      usuario_email: 'warning@example.com',
      tipo_declarado: 'image/png',
      formato_detectado: 'jpeg'
    });
    assert.doesNotMatch(JSON.stringify(warnings), /private-name/);
  } finally {
    console.warn = originalWarn;
    if (savedSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = savedSecret;
  }
});

test('invalid images send detected format and file context, while allowed mismatches do not alert', async () => {
  const nodemailer = require('nodemailer');
  const originalCreateTransport = nodemailer.createTransport;
  const savedEnv = Object.fromEntries(
    ['NODE_ENV', 'RENDER', 'MAIL_ALERTS_ENABLED', 'SLACK_WEBHOOK_URL', 'DISCORD_WEBHOOK_URL', 'JWT_SECRET'].map(key => [key, process.env[key]])
  );
  const emails = [];
  nodemailer.createTransport = () => ({ sendMail: async message => { emails.push(message); } });
  process.env.NODE_ENV = 'production';
  process.env.MAIL_ALERTS_ENABLED = 'true';
  process.env.SLACK_WEBHOOK_URL = '';
  process.env.DISCORD_WEBHOOK_URL = '';
  process.env.JWT_SECRET = 'image-alert-test-secret';
  try {
    const jpeg = await sharp({ create: { width: 10, height: 12, channels: 3, background: 'white' } }).jpeg().toBuffer();
    const gif = await sharp({ create: { width: 10, height: 12, channels: 3, background: 'white' } }).gif().toBuffer();
    const response = await post('/crearTicketera', [gif]);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'El formato real de la imagen no está permitido.' });
    assert.equal(uploads.length, 0);
    assert.equal(emails.length, 1);
    assert.match(emails[0].html, /captura\[.\]png/);
    assert.match(emails[0].html, /image\/png/);
    assert.match(emails[0].html, /gif/);
    assert.match(emails[0].html, /ONBOARDING/);
    assert.match(emails[0].html, /Tamaño en bytes/);
    assert.match(emails[0].html, /Ancho en píxeles/);

    const mismatch = await post('/crearTicketera', [jpeg], { ip: '192.0.2.19' });
    assert.equal(mismatch.status, 201);
    assert.equal(uploads.length, 1);
    assert.equal(emails.length, 1);

    const invalidType = await post('/crearTicketera', [jpeg], {
      type: 'application/pdf', name: '<img>.pdf', ip: '192.0.2.9'
    });
    assert.equal(invalidType.status, 400);
    assert.equal(emails.length, 2);
    assert.match(emails[1].html, /Archivo rechazado/);
    assert.match(emails[1].html, /&lt;img&gt;\.pdf/);
    assert.match(emails[1].html, /application\/pdf/);
    assert.doesNotMatch(emails[1].html, /<img>/);

    const tooLarge = await post('/crearTicketera', [Buffer.alloc(5 * 1024 * 1024 + 1)], {
      ip: '192.0.2.10'
    });
    assert.equal(tooLarge.status, 400);
    assert.equal(emails.length, 3);
    assert.match(emails[2].html, /LIMIT_FILE_SIZE/);

    failInsert = true;
    const partial = await post('/crearTicketera', [image], { ip: '192.0.2.11' });
    assert.equal(partial.status, 500);
    assert.equal((await partial.json()).ticketCreado, true);
    assert.equal(emails.length, 4);
    assert.match(emails[3].html, /El ticket fue creado/);

    failInsert = false;
    const normal = await postJson('/crearTicketera', {
      servicio: 'ONBOARDING', ticket: { comentario: 'Consulta normal' }
    });
    assert.equal(normal.status, 201);
    assert.equal(emails.length, 4);
    const priorCreations = creations;
    const suspicious = await fetch(`${base}/crearTicketera`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.12' },
      body: JSON.stringify({
        servicio: 'ONBOARDING',
        ticket: { comentario: 'SELECT 1', observaciones: [{ contenido: 'Caso #123' }] }
      })
    });
    assert.equal(suspicious.status, 201);
    assert.equal(creations, priorCreations + 1);
    assert.equal(createdPayloads.at(-1).p_ticket.comentario, 'SELECT 1');
    assert.equal(emails.length, 5);
    assert.match(emails[4].subject, /Revisión informativa/);
    assert.match(emails[4].html, /El ticket fue creado/);
    assert.match(emails[4].html, /no bloquea la solicitud/);
    assert.doesNotMatch(emails[4].html, /Una solicitud devolvió un error/);
    assert.match(emails[4].html, /ticket\[.\]comentario/);
    assert.match(emails[4].html, /53454c4543542031/);
    assert.match(emails[4].html, />Total de coincidencias<\/td>\s*<td[^>]*>2<\/td>/);
    assert.doesNotMatch(emails[4].html, /SELECT 1/);

    const longScript = '<script>' + 'x'.repeat(1500) + '</script>';
    const longAccepted = await fetch(`${base}/crearTicketera`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.13' },
      body: JSON.stringify({ servicio: 'IT', ticket: { comentario: longScript } })
    });
    assert.equal(longAccepted.status, 201);
    assert.equal(emails.length, 6);
    assert.match(emails[5].subject, /Revisión informativa/);
    assert.match(emails[5].html, />Coincidencia truncada<\/td>\s*<td[^>]*>Sí<\/td>/);
    assert.doesNotMatch(emails[5].html, /<script>|x{100}/);

    const sendReview = (user, ip) => fetch(`${base}/crearTicketera`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, 'X-Test-User': user },
      body: JSON.stringify({ servicio: 'ONBOARDING', ticket: { comentario: 'SELECT 1' } })
    });
    assert.equal((await sendReview('user-a', '192.0.2.14')).status, 201);
    assert.equal(emails.length, 7);
    assert.equal((await sendReview('user-a', '192.0.2.14')).status, 201);
    assert.equal(emails.length, 7);
    assert.equal((await sendReview('user-b', '192.0.2.14')).status, 201);
    assert.equal(emails.length, 8);
    assert.equal((await sendReview('user-a', '192.0.2.15')).status, 201);
    assert.equal(emails.length, 9);
    const differentType = await post('/crearTicketera', [gif], { ip: '192.0.2.14', user: 'user-a' });
    assert.equal(differentType.status, 400);
    assert.equal(emails.length, 10);
    assert.match(emails[9].subject, /Alerta de seguridad/);

    failInsert = true;
    const failedReview = await post('/crearTicketera', [image], {
      ip: '192.0.2.16', ticket: { comentario: 'SELECT 1' }
    });
    assert.equal(failedReview.status, 500);
    assert.equal((await failedReview.json()).ticketCreado, true);
    assert.equal(emails.length, 12);
    assert.match(emails[11].subject, /Revisión informativa/);
    assert.match(emails[11].html, /El ticket fue creado; la operación posterior falló/);

    const token = jwt.sign({
      sub: 'image-user', email: 'image-user@example.com', name: 'Usuario Imagen',
      rol: 'Agente', rango: 5, segmento: ['ONBOARDING'],
      herramientas: [{ id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }]
    }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const authenticatedMismatch = await post('/api/crearTicketera', [gif], {
      ip: '192.0.2.17', token
    });
    assert.equal(authenticatedMismatch.status, 400);
    assert.equal(emails.length, 13);
    for (const value of ['image-user', 'image-user@example.com', 'Usuario Imagen', 'Agente', 'ONBOARDING', 'Autenticada']) {
      assert.ok(emails[12].html.includes(value), `Missing ${value} in image alert`);
    }

    const missingSession = await post('/api/crearTicketera', [jpeg], { ip: '192.0.2.18' });
    assert.equal(missingSession.status, 401);
    assert.equal(emails.length, 13);
  } finally {
    nodemailer.createTransport = originalCreateTransport;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('no profile can add or modify images after creation', async () => {
  const response = await post('/subirImagenesTicketera');
  assert.equal(response.status, 403);
  assert.equal(uploads.length, 0);
  assert.equal(inserts.length, 0);
});

test('Ticketera image proxy streams the authorized image through the API', async () => {
  listedTickets = [{
    id: 1,
    tipo_ticketera: 3,
    imagenes: [{
      ruta_archivo: 'tickets/TEST-1/TEST-1-1.webp',
      tipo_mime: 'image/webp'
    }]
  }];
  const originalFetch = global.fetch;
  global.fetch = async (input, init) => {
    if (String(input).startsWith(base)) return originalFetch(input, init);
    assert.equal(String(input), 'https://signed.example/tickets/TEST-1/TEST-1-1.webp');
    return new Response(Buffer.from('image bytes'), {
      status: 200,
      headers: { 'Content-Type': 'image/webp' }
    });
  };
  try {
    const response = await originalFetch(`${base}/ticketera/imagenes/ONBOARDING/1/0`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(await response.text(), 'image bytes');
    assert.deepEqual(signedPaths, [{
      bucket: 'ticketera-imagenes',
      path: 'tickets/TEST-1/TEST-1-1.webp',
      expiresIn: 60
    }]);
  } finally {
    global.fetch = originalFetch;
  }
});

test('Ticketera image proxy denies access to a service not assigned to the user', async () => {
  const response = await fetch(`${base}/ticketera/imagenes/DEGRA/1/0`);
  assert.equal(response.status, 403);
  assert.equal(signedPaths.length, 0);
});

test('failed cleanup still returns the created case and attempts Storage cleanup', async () => {
  failInsert = true;
  failCleanup = true;
  const response = await post('/crearTicketera');
  assert.equal(response.status, 500);
  const body = await response.json();
  assert.equal(body.ticketCreado, true);
  assert.equal(body.caso_id, 1);
  assert.deepEqual(removed, [uploads[0].path]);
});
