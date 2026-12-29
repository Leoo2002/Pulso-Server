const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const sharp = require('sharp');
const { logSecurityEvents } = require('../middlewares/security-validation.middleware');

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
const client = {
  rpc: async (name) => {
    if (name === 'crear_ticket_ticketera') {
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
  app.use(express.json(), logSecurityEvents);
  app.use((req, _res, next) => {
    req.user = { rango: 5, email: 'test@example.com', name: 'Usuario Test', herramientas: [
      { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' },
      { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }
    ] };
    next();
  });
  app.use(ticketera, tickets);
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
});

async function post(route, images = [image], options = {}) {
  const form = new FormData();
  const fields = route === '/tickets' ? {
    type: 'ticket', userCode: 'U123456', leaderDni: '12345678',
    incidentDate: '2026-10-28', channel: 'digital',
    customerType: 'movil', customerDni: '12345678', motive: 'delivery'
  } : {
    servicio: caseType === 2 ? 'VENTAS' : caseReg === 'ITRACKER' ? 'IT' : 'ONBOARDING',
    ticket: JSON.stringify(caseType === 2 ? {
      usuario_teco: 'U123456', nombre: 'Agente', lider: 'Lider', canal: 'Digital',
      tipo_venta: 'Hogar', motivo: 'App', submotivo: 'Test', numero_gestion: '12345',
      dni_cliente: '12345678', telefono_contacto: '1122334455', comentario_carga: 'Test'
    } : {})
  };
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  for (const buffer of images) {
    form.append(route === '/tickets' ? 'images' : 'imagenes',
      new Blob([buffer], { type: options.type || 'image/png' }), options.name || 'captura.png');
  }
  return fetch(`${base}${route}`, {
    method: 'POST', body: form,
    headers: options.ip ? { 'X-Forwarded-For': options.ip } : {}
  });
}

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

test('image mismatch sends detected format and file context without changing the response', async () => {
  const nodemailer = require('nodemailer');
  const originalCreateTransport = nodemailer.createTransport;
  const savedEnv = Object.fromEntries(['NODE_ENV', 'RENDER', 'MAIL_ALERTS_ENABLED'].map(key => [key, process.env[key]]));
  const emails = [];
  nodemailer.createTransport = () => ({ sendMail: async message => { emails.push(message); } });
  process.env.NODE_ENV = 'production';
  process.env.MAIL_ALERTS_ENABLED = 'true';
  try {
    const jpeg = await sharp({ create: { width: 10, height: 12, channels: 3, background: 'white' } }).jpeg().toBuffer();
    const response = await post('/crearTicketera', [jpeg]);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'El contenido de la imagen no coincide con su formato declarado.' });
    assert.equal(uploads.length, 0);
    assert.equal(emails.length, 1);
    assert.match(emails[0].html, /captura\[.\]png/);
    assert.match(emails[0].html, /image\/png/);
    assert.match(emails[0].html, /jpeg/);
    assert.match(emails[0].html, /ONBOARDING/);
    assert.match(emails[0].html, /tamano_bytes/);
    assert.match(emails[0].html, /ancho/);

    const invalidType = await post('/crearTicketera', [jpeg], {
      type: 'application/pdf', name: '<img>.pdf', ip: '192.0.2.9'
    });
    assert.equal(invalidType.status, 400);
    assert.equal(emails.length, 2);
    assert.match(emails[1].html, /archivo_rechazado/);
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
