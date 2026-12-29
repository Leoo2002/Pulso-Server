const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'ticketera-local-test-secret';
const databasePath = require.resolve('../config/database');
const originalDatabase = require.cache[databasePath];
let tools;
let toolsError;
let calls;
let caseType;
let caseError;
let createResult;
let createError;
let listResult;
let signedPaths;
let deleteResult;
let deleteError;
let deleteCase;
let deleteCaseError;
let ticketImages;
let ticketImagesError;
let storageRemoveError;
let storageRemoveCalls;
let deleteOrder;
const query = {
  select() { return this; },
  eq() { return this; },
  in() { return this; },
  maybeSingle: async () => ({ data: caseType ? { tipo_ticketera: caseType } : null, error: caseError })
};
const deleteCaseQuery = {
  columns: '',
  select(columns) { this.columns = columns; return this; },
  eq() { return this; },
  in() { return this; },
  async maybeSingle() {
    return this.columns === 'tipo_ticketera'
      ? { data: caseType ? { tipo_ticketera: caseType } : null, error: caseError }
      : { data: deleteCase, error: deleteCaseError };
  },
  then(resolve, reject) {
    const data = this.columns === 'tipo_ticketera'
      ? (caseType ? { tipo_ticketera: caseType } : null)
      : deleteCase;
    const error = this.columns === 'tipo_ticketera' ? caseError : deleteCaseError;
    return Promise.resolve({ data, error }).then(resolve, reject);
  }
};
const ticketImagesQuery = {
  select() { return this; },
  eq() { return this; },
  then(resolve, reject) {
    return Promise.resolve({ data: ticketImages, error: ticketImagesError }).then(resolve, reject);
  }
};
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { supabase: {
    rpc: async (name, params) => {
      calls.push({ name, params });
      if (name === 'eliminar_ticket_ticketera') deleteOrder.push('rpc');
      if (name === 'obtener_herramientas_usuario') return { data: tools, error: toolsError };
      if (name === 'crear_ticket_ticketera') return { data: createResult, error: createError };
      if (name === 'actualizar_estado_ticketera') return { data: createResult, error: createError };
      if (name === 'actualizar_ticket_ventas') return { data: createResult, error: createError };
      if (name === 'eliminar_ticket_ticketera') return { data: deleteResult, error: deleteError };
      if (name === 'obtener_tickets') return { data: listResult, error: null };
      if (name === 'obtener_tickets_ticketera') return { data: listResult, error: null };
      if (name === 'obtener_analitica_ticketera_multi') {
        return { data: { servicio: params.p_servicio, kpis: {}, distribuciones: {}, volumen: [] }, error: null };
      }
      if (name === 'obtener_detalle_analitica_ticketera_multi') {
        return { data: { items: [], total: 0 }, error: null };
      }
      if (name === 'obtener_equipos_agentes_ticketera_multi') {
        return { data: { total: {}, equipos: [], agentes: [] }, error: null };
      }
      if (name === 'exportar_analitica_ticketera_multi') {
        return { data: { analitica: { kpis: {}, distribuciones: {}, volumen: [] },
          columnas: ['id'], items: [], total: 0 }, error: null };
      }
      if (name === 'obtener_usuarios_nomina') return { data: {
        usuario: 'UPREVIEW', rango: 0, segmentos: []
      }, error: null };
      throw new Error(`Unexpected business RPC: ${name}`);
    },
    schema: () => ({ from: (table) => table === 'ticketera_casos'
      ? deleteCaseQuery
      : table === 'ticketera_imagenes' ? ticketImagesQuery : query }),
    storage: { from: () => ({
      createSignedUrl: async (path) => {
        signedPaths.push(path);
        return { data: { signedUrl: `https://signed.example/${path}` }, error: null };
      },
      remove: async (paths) => {
        storageRemoveCalls.push(paths);
        deleteOrder.push('storage');
        return { data: paths.map((name) => ({ name })), error: storageRemoveError };
      }
    }) }
  } }
};
const { requireTicketeraAccess, sendTicketeraAccess, sendTicketeraPolicy, normalizeTicketera } = require('./ticketera-access');
const { validateRequestBody } = require('./security-validation.middleware');
const tickets = require('../routes/tickets.routes');
const ticketera = require('../routes/ticketera.routes');
const degra = require('../routes/degra-ticketera.routes');
const analytics = require('../routes/ticketera-analytics.routes');
const alerts = require('../routes/alertas-operativas.routes');
const auth = require('../routes/auth.routes');
const nomina = require('../routes/nomina.routes');
if (originalDatabase) require.cache[databasePath] = originalDatabase;
else delete require.cache[databasePath];

let server;
let base;
let textReviews;
before(async () => {
  const app = express();
  app.use(express.json(), cookieParser());
  app.use((req, res, next) => {
    try {
      req.user = jwt.verify(req.cookies['login-jwt'], process.env.JWT_SECRET);
      next();
    } catch {
      res.status(401).json({ error: 'Sesion invalida.' });
    }
  });
  app.get('/ticketera/acceso', requireTicketeraAccess(), sendTicketeraAccess);
  app.get('/ticketera/permisos', requireTicketeraAccess(), sendTicketeraPolicy);
  app.get('/unrelated', (_req, res) => res.json({ ok: true }));
  app.get('/allowed/:ticketera', (req, res, next) =>
    requireTicketeraAccess(req.params.ticketera)(req, res, next), (_req, res) => res.json({ ok: true }));
  app.use('/api', validateRequestBody, (req, res, next) => {
    const json = res.json;
    res.json = function(body) {
      if (res.locals.ticketTextReview) textReviews.push(res.locals.ticketTextReview);
      return json.call(this, body);
    };
    next();
  }, ticketera, degra);
  app.use('/auth', auth);
  app.use(analytics, tickets, alerts, ticketera, degra, nomina);
  // Detect accidental router-wide authorization on unrelated routes.
  app.get('/historico-test', (_req, res) => res.json({ ok: true }));
  server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });
beforeEach(() => {
  tools = [];
  toolsError = null;
  calls = [];
  textReviews = [];
  caseType = 'ONBOARDING';
  caseError = null;
  createResult = { ok: true, caso_id: 23, id_tck: 'ONB-23', tipo_reg: 'ITRACKER', tipo_ticketera: 3 };
  createError = null;
  listResult = [];
  signedPaths = [];
  deleteResult = { success: true, message: 'Ticket eliminado correctamente.', id_tck: 'TKT-24', caso_id: 24 };
  deleteError = null;
  deleteCase = { id: 24, id_tck: 'TKT-24' };
  deleteCaseError = null;
  ticketImages = [];
  ticketImagesError = null;
  storageRemoveError = null;
  storageRemoveCalls = [];
  deleteOrder = [];
});

test('maps numeric service IDs to ticketera access names', () => {
  assert.equal(normalizeTicketera(2), 'VENTAS');
  assert.equal(normalizeTicketera(3), 'ONBOARDING');
  assert.equal(normalizeTicketera(4), 'DEGRA');
  assert.equal(normalizeTicketera('3'), 'ONBOARDING');
});

test('creates an IT case through the shared RPC with the authenticated creator email', async () => {
  tools = [{ id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }];
  const response = await request('/crearTicketera', {
    method: 'POST',
    body: {
      servicio: 'IT',
      ticket: {
        email: 'forged@example.com',
        tipo: 'eTracker',
        motivo: 'App',
        numero_gestion: 'IT-123'
      }
    }
  });

  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), createResult);
  assert.deepEqual(calls.find(({ name }) => name === 'crear_ticket_ticketera'), {
    name: 'crear_ticket_ticketera',
    params: {
      p_servicio: 'IT',
      p_ticket: {
        email: 'real@example.com',
        tipo: 'eTracker',
        motivo: 'App',
        numero_gestion: 'IT-123'
      }
    }
  });
});

test('creates an Onboarding TICKY as an ITracker even if its service is sent as ONBOARDING', async () => {
  tools = [{ id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }];
  const response = await request('/crearTicketera', {
    method: 'POST',
    body: {
      servicio: 'ONBOARDING',
      ticket: {
        tipo: 'TICKY',
        motivo: 'Reclamo IT',
        email: 'forged@example.com'
      }
    }
  });

  assert.equal(response.status, 201);
  assert.deepEqual(calls.find(({ name }) => name === 'crear_ticket_ticketera'), {
    name: 'crear_ticket_ticketera',
    params: {
      p_servicio: 'IT',
      p_ticket: {
        tipo: 'TICKY',
        motivo: 'Reclamo IT',
        email: 'real@example.com'
      }
    }
  });
});

test('saves the Ventas IT number through the state RPC', async () => {
  tools = [{ id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }];
  caseType = 2;
  const response = await request('/actualizarEstadoTicketeraVentas', {
    method: 'PATCH',
    range: 5,
    body: {
      caso_id: 23,
      estado: 'Cerrado OK',
      observacion: 'Se informa número IT',
      numero_it: 'IT-2026-1234'
    }
  });

  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(calls.find(({ name }) => name === 'actualizar_estado_ticketera'), {
    name: 'actualizar_estado_ticketera',
    params: {
      p_caso_id: 23,
      p_estado: 'Cerrado OK',
      p_observacion: 'Se informa número IT',
      p_email: 'real@example.com',
      p_numero_it: 'IT-2026-1234'
    }
  });
});

test('passes the selected leader to the unified ticket listing RPC', async (t) => {
  tools = [{ id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }];
  const response = await request('/obtenerTickets?servicio=VENTAS&p_busqueda=All&lider=Equipo%20Ventas&dateFrom=2026-10-01&dateTo=2026-10-29', { range: 2 });

  assert.equal(response.status, 200);
  assert.deepEqual(calls.find(({ name }) => name === 'obtener_tickets'), {
    name: 'obtener_tickets',
    params: {
      p_servicio: 'VENTAS',
      p_busqueda: 'All',
      p_fecha_desde: '2026-10-01',
      p_fecha_hasta: '2026-10-29',
      p_lider: 'Equipo Ventas'
    }
  });

  await t.test('lists Degra tickets and ITrackers through obtener_tickets_ticketera', async () => {
    tools = [{ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }];
    listResult = [{
      id: 23, tipo_reg: 'ITRACKER', tipo_ticketera: 4, fecha_creacion: '2026-10-28T10:00:00Z',
      lider: 'Equipo Degra', estado_actual: 'Reportado',
      degra: { tipo_reclamo_circuito: 'ITRACKER', numero_it: 'IT-2026-456' },
      imagenes: [], observaciones: []
    }];
    const response = await request('/obtenerTickets?servicio=DEGRA&p_busqueda=ITRACKER');

    assert.equal(response.status, 200);
    const [ticket] = await response.json();
    assert.equal(ticket.tipo_reg, 'ITRACKER');
    assert.equal(ticket.degra.numero_it, 'IT-2026-456');
    assert.deepEqual(calls.find(({ name }) => name === 'obtener_tickets_ticketera'), {
      name: 'obtener_tickets_ticketera',
      params: { p_servicio: 'DEGRA', p_busqueda: 'ITRACKER' }
    });
    assert.equal(calls.some(({ name }) => name === 'obtener_tickets'), false);
  });

  await t.test('reloads a Degra ITracker case from obtener_tickets_ticketera after management', async () => {
    tools = [{ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }];
    listResult = [{
      id: 23, tipo_reg: 'ITRACKER', tipo_ticketera: 4, degra: { tipo_reclamo_circuito: 'ITRACKER' },
      imagenes: [], observaciones: []
    }];
    const response = await request('/obtenerTicketsDegra?p_busqueda=All&caso_id=23');

    assert.equal(response.status, 200);
    assert.equal((await response.json())[0].tipo_reg, 'ITRACKER');
    assert.deepEqual(calls.find(({ name }) => name === 'obtener_tickets_ticketera'), {
      name: 'obtener_tickets_ticketera',
      params: { p_servicio: 'DEGRA', p_busqueda: '23' }
    });
  });

  await t.test('updates Degra ITrackers through the state RPC with the contact status', async () => {
    tools = [{ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }];
    caseType = 4;
    const response = await request('/actualizarEstadoTicketeraDegra', {
      method: 'PATCH',
      range: 5,
      body: {
        caso_id: 23,
        estado: 'Resuelto',
        observacion: 'Seguimiento de ITracker',
        contacto: 'Sin respuesta'
      }
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls.find(({ name }) => name === 'actualizar_estado_ticketera'), {
      name: 'actualizar_estado_ticketera',
      params: {
        p_caso_id: 23,
        p_estado: 'Resuelto',
        p_observacion: 'Seguimiento de ITracker',
        p_email: 'real@example.com',
        p_numero_it: null,
        p_contacto: 'Sin respuesta'
      }
    });
  });

  await t.test('rejects unsupported Degra contact statuses before calling the RPC', async () => {
    tools = [{ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }];
    caseType = 4;
    const response = await request('/actualizarEstadoTicketeraDegra', {
      method: 'PATCH',
      range: 5,
      body: {
        caso_id: 23,
        estado: 'Resuelto',
        observacion: 'Seguimiento',
        contacto: 'Contactado'
      }
    });

    assert.equal(response.status, 400);
    assert.equal(calls.some(({ name }) => name === 'actualizar_estado_ticketera'), false);
  });
});

test('saves the Degra IT number through the state RPC', async () => {
  tools = [{ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }];
  caseType = 4;
  const response = await request('/actualizarEstadoTicketeraDegra', {
    method: 'PATCH',
    range: 5,
    body: {
      caso_id: 23,
      estado: 'Resuelto',
      observacion: 'Seguimiento iniciado',
      numero_it: 'IT-2026-456'
    }
  });

  assert.equal(response.status, 200);
  assert.deepEqual(calls.find(({ name }) => name === 'actualizar_estado_ticketera'), {
    name: 'actualizar_estado_ticketera',
    params: {
      p_caso_id: 23,
      p_estado: 'Resuelto',
      p_observacion: 'Seguimiento iniciado',
      p_email: 'real@example.com',
      p_numero_it: 'IT-2026-456',
      p_contacto: null
    }
  });
});

test('filters ONBOARDING and VENTAS classifications and multiple statuses in the permitted scope', async () => {
  for (const [service, id, name] of [['ONBOARDING', 3, 'TICKETERA_ONBOARDING'], ['VENTAS', 2, 'TICKETERA_VENTAS']]) {
    tools = [{ id_herramienta: id === 3 ? 10 : 11, nombre: name }];
    const detailKey = id === 3 ? 'ticket' : 'ventas';
    listResult = [
      { id: 1, tipo_ticketera: id, tipo_reg: 'TICKET', email: 'real@example.com', estado_actual: id === 3 ? 'En gestión' : 'Reportado', [detailKey]: { motivo: 'A', submotivo: 'X' } },
      { id: 2, tipo_ticketera: id, tipo_reg: 'TICKET', email: 'real@example.com', estado_actual: id === 3 ? 'Resuelto' : 'Cerrado OK', [detailKey]: { motivo: 'A', submotivo: 'X' } },
      { id: 3, tipo_ticketera: id, tipo_reg: 'TICKET', email: 'real@example.com', estado_actual: id === 3 ? 'Resuelto' : 'Cerrado OK', [detailKey]: { motivo: 'A', submotivo: 'Y' } },
      { id: 4, tipo_ticketera: id, tipo_reg: 'TICKET', email: 'other@example.com', estado_actual: id === 3 ? 'Resuelto' : 'Cerrado OK', [detailKey]: { motivo: 'A', submotivo: 'X' } },
      { id: 5, tipo_ticketera: id, tipo_reg: 'TICKET', email: 'real@example.com', estado_actual: id === 3 ? 'Resuelto' : 'Cerrado OK', [detailKey]: null }
    ];
    if (id === 3) listResult.push({ id: 6, tipo_ticketera: 3, tipo_reg: 'ITRACKER', email: 'real@example.com', estado_actual: 'Resuelto', it: { motivo: 'Smarthome' } });
    const query = new URLSearchParams({ servicio: service, scope: 'mine', types: 'ticket',
      statuses: id === 3 ? 'en_curso,resuelto' : 'reportado,cerrado ok', motivoPrincipal: 'A', submotivo: 'X' });
    const response = await request(`/obtenerTickets?${query}`, { range: 0 });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).map((item) => item.id), [1, 2]);
    if (id === 3) {
      const itQuery = new URLSearchParams({ servicio: service, scope: 'mine', types: 'itracker', motivoPrincipal: 'Smarthome' });
      const itResponse = await request(`/obtenerTickets?${itQuery}`, { range: 0 });
      assert.deepEqual((await itResponse.json()).map((item) => item.id), [6]);
    }
    for (const invalid of ['contacto=Rellamar', 'requiereContacto=true', 'statuses=invalido', 'types=ticket,invalido']) {
      const bad = await request(`/obtenerTickets?servicio=${service}&scope=mine&${invalid}`, { range: 0 });
      assert.equal(bad.status, 400);
    }
  }
});

test('combines Degra multiselect and classification filters before returning results', async () => {
  tools = [{ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }];
  const makeCase = (id, tipo_reg, estado_actual, requiere_contacto, motivo_principal, submotivo) => ({
    id, tipo_reg, estado_actual, tipo_ticketera: 4, fecha_creacion: '2026-11-20T12:00:00Z',
    email: 'real@example.com',
    degra: { requiere_contacto, motivo_principal, submotivo }
  });
  listResult = [
    makeCase(1, 'TICKET', 'Pendiente de BO', false, 'Pagos y Suspensiones', 'Rehabilitación urgente de línea'),
    makeCase(2, 'ITRACKER', 'En gestión', 'false', 'Pagos y Suspensiones', 'Rehabilitación urgente de línea'),
    makeCase(3, 'TICKET', 'Resuelto', false, 'Pagos y Suspensiones', 'Rehabilitación urgente de línea'),
    makeCase(4, 'TICKET', 'En gestión', null, 'Pagos y Suspensiones', 'Rehabilitación urgente de línea'),
    makeCase(5, 'TICKET', 'En gestión', false, 'Otro', 'Rehabilitación urgente de línea'),
    makeCase(6, 'TICKET', 'En gestión', false, 'Pagos y Suspensiones', 'Otro'),
    makeCase(7, 'TICKET', 'Reportado', true, 'Pagos y Suspensiones', 'Rehabilitación urgente de línea')
  ];
  const query = new URLSearchParams({
    servicio: 'DEGRA', scope: 'mine', types: 'ticket,itracker',
    statuses: 'pendiente_bo,en_curso', requiereContacto: 'false',
    motivoPrincipal: 'Pagos y Suspensiones', submotivo: 'Rehabilitación urgente de línea'
  });
  const response = await request(`/obtenerTickets?${query}`, { range: 0 });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).map((item) => item.id), [1, 2]);

  const allResponse = await request('/obtenerTickets?servicio=DEGRA&scope=mine', { range: 0 });
  assert.equal(allResponse.status, 200);
  assert.equal((await allResponse.json()).length, 7);

  const yesQuery = new URLSearchParams({
    servicio: 'DEGRA', scope: 'mine', statuses: 'pendiente', requiereContacto: 'true'
  });
  const yesResponse = await request(`/obtenerTickets?${yesQuery}`, { range: 0 });
  assert.equal(yesResponse.status, 200);
  assert.deepEqual((await yesResponse.json()).map((item) => item.id), [7]);

  const unscopedResponse = await request('/obtenerTickets?servicio=DEGRA&requiereContacto=false', { range: 0 });
  assert.equal(unscopedResponse.status, 403);

  for (const invalid of ['types=ticket,invalido', 'statuses=en_curso,invalido', 'requiereContacto=maybe']) {
    const invalidResponse = await request(`/obtenerTickets?servicio=DEGRA&scope=mine&${invalid}`, { range: 0 });
    assert.equal(invalidResponse.status, 400);
  }
});

test('updates and filters new Degra statuses and current contact', async () => {
  tools = [{ id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }];
  caseType = 4;
  for (const estado of ['NO se resuelve', 'Otro Proveedor']) {
    calls = [];
    const response = await request('/actualizarEstadoTicketeraDegra', {
      method: 'PATCH', range: 5,
      body: { caso_id: 23, estado, observacion: 'Seguimiento', contacto: 'Rellamar' }
    });
    assert.equal(response.status, 200);
    const rpc = calls.find(({ name }) => name === 'actualizar_estado_ticketera');
    assert.equal(rpc.params.p_estado, estado);
    assert.equal(rpc.params.p_contacto, 'Rellamar');
  }
  listResult = [
    { id: 1, tipo_ticketera: 4, tipo_reg: 'TICKET', estado_actual: 'NO se resuelve', email: 'real@example.com',
      degra: { contacto: 'Rellamar' }, observaciones: [] },
    { id: 2, tipo_ticketera: 4, tipo_reg: 'ITRACKER', estado_actual: 'Otro Proveedor', email: 'real@example.com',
      degra: { contacto: 'Rellamar' }, observaciones: [] },
    { id: 3, tipo_ticketera: 4, tipo_reg: 'TICKET', estado_actual: 'Otro Proveedor', email: 'real@example.com',
      degra: { contacto: 'Sin respuesta' }, observaciones: [{ contacto: 'Rellamar' }] },
    { id: 4, tipo_ticketera: 4, tipo_reg: 'TICKET', estado_actual: 'En gestión', email: 'real@example.com',
      degra: { contacto: 'Rellamar' }, observaciones: [] }
  ];
  const query = new URLSearchParams({
    servicio: 'DEGRA', scope: 'mine', statuses: 'no_se_resuelve,otro_proveedor', contacto: 'Rellamar'
  });
  const response = await request(`/obtenerTickets?${query}`, { range: 0 });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).map((item) => item.id), [1, 2]);
});

function request(path, { range = 0, email = 'real@example.com', role = 'Perfil', method = 'GET', body, token, form } = {}) {
  const session = token ?? jwt.sign({
    email, rango: range, herramientas: tools, segmento: ['VENTAS MOVIL'], usuario: 'U123456', rol: role
  }, process.env.JWT_SECRET, { expiresIn: '5m' });
  return fetch(`${base}${path}`, {
    method,
    headers: {
      Cookie: `login-jwt=${session}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: form || (body ? JSON.stringify(body) : undefined)
  });
}

test('only Developers can delete tickets through the shared deletion RPC', async () => {
  ticketImages = [{ ruta_archivo: 'tickets/TKT-24/TKT-24-1.png' }];
  const response = await request('/ticketera/TKT-24', {
    method: 'DELETE',
    role: 'DESARROLLADOR',
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), deleteResult);
  assert.deepEqual(storageRemoveCalls, [['tickets/TKT-24/TKT-24-1.png']]);
  assert.deepEqual(deleteOrder, ['storage', 'rpc']);
  assert.deepEqual(calls, [{
    name: 'eliminar_ticket_ticketera',
    params: { p_id_tck: 'TKT-24' }
  }]);
});

test('rejects other roles and invalid ticket identifiers without calling the deletion RPC', async () => {
  for (const role of ['Perfil', 'BACK OFFICE', '']) {
    const denied = await request('/ticketera/TKT-24', {
      method: 'DELETE',
      role,
      range: role === 'BACK OFFICE' ? 5 : 1
    });
    assert.equal(denied.status, 403);
  }

  const invalid = await request('/ticketera/%20', {
    method: 'DELETE',
    role: 'DESARROLLADOR',
  });
  assert.equal(invalid.status, 400);
  assert.equal(calls.length, 0);
  assert.deepEqual(storageRemoveCalls, []);
});

test('does not delete ticket records when listing or removing image files fails', async () => {
  ticketImagesError = { message: 'No se pudieron consultar las imágenes.' };
  let response = await request('/ticketera/TKT-24', { method: 'DELETE', role: 'DESARROLLADOR' });
  assert.equal(response.status, 500);
  assert.equal(calls.length, 0);

  ticketImagesError = null;
  ticketImages = [{ ruta_archivo: 'tickets/TKT-24/TKT-24-1.png' }];
  storageRemoveError = { message: 'No se pudieron eliminar las imágenes.' };
  response = await request('/ticketera/TKT-24', { method: 'DELETE', role: 'DESARROLLADOR' });
  assert.equal(response.status, 500);
  assert.equal(calls.length, 0);
  assert.deepEqual(deleteOrder, ['storage']);
});

test('JWT-scoped analytics runs before the ONBOARDING-only legacy router for all services', async () => {
  for (const [servicio, id, nombre] of [
    ['VENTAS', 11, 'TICKETERA_VENTAS'],
    ['ONBOARDING', 10, 'TICKETERA_ONBOARDING'],
    ['DEGRA', 12, 'TICKETERA_ABONO_DEGRA']
  ]) {
    tools = [{ id_herramienta: id, nombre }];
    for (const suffix of ['', '/detail', '/export', '/teams']) {
      const response = await request(`/tickets/analytics${suffix}`, {
        range: 2, method: 'POST', body: { servicio }
      });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal(calls.at(-1).params.p_servicio, servicio);
      calls = [];
      const denied = await request(`/tickets/analytics${suffix}`, {
        range: 2, method: 'POST', body: { servicio: servicio === 'VENTAS' ? 'DEGRA' : 'VENTAS' }
      });
      assert.equal(denied.status, 403);
      assert.equal(calls.length, 0);
    }
  }
});

test('requires a valid session and rejects nonexistent or empty ranges', async () => {
  assert.equal((await request('/ticketera/acceso', { token: 'invalid' })).status, 401);
  for (const range of [6, 7, '', null, 'invalid', true, false, [1]]) {
    assert.equal((await request('/ticketera/acceso', { range })).status, 403);
  }
  assert.equal(calls.length, 0);
});

test('denies users without a ticketera assignment, including the view guard', async () => {
  assert.equal((await request('/ticketera/acceso')).status, 403);
  assert.equal((await request('/auth/validar-acceso?view=tickets')).status, 403);
});

test('derives permissions from signed tools, never the body, query or a new RPC', async () => {
  tools = [{ id_herramienta: 11, nombre: 'Ticketera_VENTAS' }];
  const response = await request('/ticketera/acceso?mail=other@example.com');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [{ id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }]);
  assert.deepEqual(calls, []);
  assert.equal((await request('/crearIT', {
    method: 'POST', body: { mail: 'onbo@example.com', rango: 1 }
  })).status, 403);
});

test('enforces every combination of assigned and requested ticketera for agent, leader and BO', async () => {
  const names = ['ONBOARDING', 'VENTAS', 'DEGRA'];
  for (const range of [0, 1, 2, 3, 4, 5]) {
    for (let mask = 0; mask < 8; mask++) {
      tools = names.flatMap((name, index) => mask & (1 << index)
        ? [{ id_herramienta: 10 + index,
          nombre: ['TICKETERA_ONBOARDING', 'TICKETERA_VENTAS', 'TICKETERA_ABONO_DEGRA'][index] }] : []);
      for (let index = 0; index < names.length; index++) {
        assert.equal((await request(`/allowed/${names[index]}`, { range })).status,
          mask & (1 << index) ? 200 : 403, `${range}/${mask}/${names[index]}`);
      }
    }
  }
});

test('no range bypasses the signed tool assignments', async () => {
  for (const range of [1, 3, 4]) {
    const response = await request('/ticketera/acceso', { range });
    assert.equal(response.status, 403);
    assert.equal((await request('/auth/validar-acceso?view=tickets', { range })).status, 403);
  }
  assert.equal(calls.length, 0);
});

test('normalizes canonical tool names and does not grant unrelated tools', async () => {
  tools = [{ id_herramienta: 12, nombre: ' Ticketera_ABONO_DEGRA ' }, { id_herramienta: 99, nombre: 'Other' }];
  assert.equal((await request('/allowed/DEGRA')).status, 200);
  assert.equal((await request('/allowed/ONBOARDING')).status, 403);
});

test('rejects missing or malformed signed permissions without consulting RPCs', async () => {
  for (const value of [null, {}, [null], [{ nombre: 123 }]]) {
    tools = value;
    assert.equal((await request('/ticketera/acceso')).status, 403);
  }
  assert.equal(calls.length, 0);
});

test('exposes server action permissions and profile from the verified JWT for every range', async () => {
  tools = [{ id_herramienta: 11, nombre: 'Ticketera_Ventas' }];
  for (const range of [0, 1, 2, 3, 4, 5]) {
    const response = await request('/ticketera/permisos', { range });
    assert.equal(response.status, 200);
    const policy = await response.json();
    assert.equal(policy.perfil.rango, range);
    assert.equal(policy.perfil.email, 'real@example.com');
    assert.deepEqual(policy.perfil.segmentos, [{ segmento: 'VENTAS MOVIL' }]);
    assert.equal(policy.permisos.list, range !== 0);
    assert.equal(policy.permisos.update, [1, 5].includes(range));
    assert.equal(policy.permisos.updateSales, [1, 2, 5].includes(range));
    assert.equal(policy.permisos.createAlert, range !== 0);
    assert.equal(policy.permisos.deleteAlert, range !== 0);
    assert.equal(policy.permisos.metrics, range !== 0);
    assert.equal(policy.permisos.previewProfile, range === 1);
    assert.equal(policy.herramientas.length, 1);
  }
  assert.equal(calls.length, 0);
});

test('allows leaders to update only authorized Ventas cases', async () => {
  tools = [
    { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' },
    { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' },
    { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }
  ];
  const leader = { range: 2, role: 'Perfil' };
  const policy = await (await request('/ticketera/permisos', leader)).json();
  assert.equal(policy.permisos.update, false);
  assert.equal(policy.permisos.updateSales, true);
  caseType = 2;
  for (const body of [
    { caso_id: 23, estado: 'Cerrado OK', observacion: 'Seguimiento' },
    { caso_id: 23, estado: 'Cerrado OK', observacion: 'Seguimiento', numero_it: 'IT-1' }
  ]) {
    calls = [];
    const response = await request('/actualizarEstadoTicketeraVentas', { ...leader, method: 'PATCH', body });
    assert.equal(response.status, 200);
    assert.equal(calls[0].name, body.numero_it ? 'actualizar_estado_ticketera' : 'actualizar_ticket_ventas');
  }
  caseType = 3;
  assert.equal((await request('/actualizarEstadoTicketeraVentas', {
    ...leader, method: 'PATCH', body: { caso_id: 23, estado: 'Cerrado OK' }
  })).status, 403);
  assert.equal((await request('/actualizarEstadoTicketera', {
    ...leader, method: 'PATCH', body: { caso_id: 23, estado: 'Resuelto', observacion: 'Seguimiento' }
  })).status, 403);
  assert.equal((await request('/actualizarEstadoTicketeraDegra', {
    ...leader, method: 'PATCH', body: { caso_id: 23, estado: 'Resuelto', observacion: 'Seguimiento' }
  })).status, 403);
  tools = [{ id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }];
  const otherPolicy = await (await request('/ticketera/permisos', leader)).json();
  assert.equal(otherPolicy.permisos.updateSales, false);
  caseType = 2;
  assert.equal((await request('/actualizarEstadoTicketeraVentas', {
    ...leader, method: 'PATCH', body: { caso_id: 23, estado: 'Cerrado OK' }
  })).status, 403);
});

test('allows monitored free text on ticket status updates without weakening length or permission checks', async () => {
  for (const [path, type, tool, estado] of [
    ['/api/actualizarEstadoTicketera', 3, { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }, 'Resuelto'],
    ['/api/actualizarEstadoTicketeraVentas', 2, { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }, 'Cerrado OK'],
    ['/api/actualizarEstadoTicketeraDegra', 4, { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }, 'Resuelto']
  ]) {
    tools = [tool];
    caseType = type;
    deleteCase = { id: 23, tipo_reg: 'TICKET' };
    calls = [];
    textReviews = [];
    const body = { caso_id: 23, estado, observacion: 'Revisar SELECT 1' };
    const response = await request(path, { range: 5, method: 'PATCH', body });
    assert.equal(response.status, 200, path);
    assert.equal(calls.at(-1).params.p_observacion, body.observacion);
    assert.equal(textReviews.length, 1);
    assert.equal(textReviews[0].coincidencias[0].valor_hex, Buffer.from(body.observacion).toString('hex'));

    calls = [];
    assert.equal((await request(path, { range: 5, method: 'PATCH',
      body: { ...body, observacion: 'a'.repeat(501) } })).status, 400);
    assert.equal(calls.length, 0);
    assert.equal((await request(path, { range: 0, method: 'PATCH', body })).status, 403);
    assert.equal(calls.length, 0);
  }
});

test('agents cannot list with default, general filters, wildcard or All on any listing route', async () => {
  tools = [
    { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' },
    { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' },
    { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }
  ];
  for (const path of [
    '/obtenerTickets?servicio=ONBOARDING', '/obtenerTickets?servicio=VENTAS',
    '/obtenerTickets?servicio=DEGRA', '/obtenerTicketsVentas?', '/obtenerTicketsDegra?'
  ]) {
    for (const suffix of ['', '&p_busqueda=All', '&p_busqueda=%25', '&p_busqueda=___',
      '&p_busqueda=a%25', '&status=pendiente', '&lider=Equipo&dateFrom=2026-10-01']) {
      assert.equal((await request(path + suffix)).status, 403, path + suffix);
    }
    assert.equal((await request(path + '&p_busqueda=12345678')).status, 200, path);
    assert.equal((await request(path + '&scope=mine')).status, 200, path);
  }
  assert.equal((await request('/tickets?status=pendiente')).status, 403);
  assert.ok(calls.every(({ name }) => ['obtener_tickets', 'obtener_tickets_ticketera'].includes(name)));
  assert.ok(calls.some(({ name }) => name === 'obtener_tickets_ticketera'));
});

test('leader and superior default listings are scoped to one month and the selected ticketera', async () => {
  tools = [{ id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }];
  for (const range of [1, 2, 3, 4, 5]) {
    const response = await request('/obtenerTickets?servicio=VENTAS', { range });
    assert.equal(response.status, 200);
    const params = calls.at(-1).params;
    assert.equal(params.p_servicio, 'VENTAS');
    assert.match(params.p_fecha_desde, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(params.p_fecha_hasta, /^\d{4}-\d{2}-\d{2}$/);
    const days = (new Date(params.p_fecha_hasta) - new Date(params.p_fecha_desde)) / 86400000;
    assert.ok(days >= 28 && days <= 31);
    assert.equal((await request('/obtenerTickets?servicio=ONBOARDING', { range })).status, 403);
  }
});

test('other roles cannot mutate ticket state even with the legacy testing flag', async () => {
  tools = [
    { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' },
    { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' },
    { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }
  ];
  process.env.TICKETERA_ALLOW_ANY_PROFILE = 'true';
  try {
    for (const range of [0, 2, 3, 4]) {
      for (const path of ['/actualizarEstadoTicketera', '/actualizarEstadoTicketeraVentas',
        '/actualizarEstadoTicketeraDegra', '/tickets/00000000-0000-4000-8000-000000000001/state']) {
        if (range === 2 && path === '/actualizarEstadoTicketeraVentas') continue;
        caseType = path.endsWith('Ventas') ? 2 : 3;
        const response = await request(path, { range, method: 'PATCH',
          body: { caso_id: 23, estado: 'Resuelto', observacion: 'forged' } });
        assert.equal(response.status, 403, `${range}/${path}`);
      }
    }
    assert.equal(calls.length, 0);
  } finally {
    delete process.env.TICKETERA_ALLOW_ANY_PROFILE;
  }
});

test('only Development may query another profile for preview', async () => {
  tools = [{ id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }];
  for (const range of [0, 2, 3, 4, 5]) {
    for (const path of ['/obtenerUsuariosNomina', '/obtenerHerramientasUsuario']) {
      assert.equal((await request(path, { range, method: 'POST', body: { mail: 'other@example.com' } })).status, 403);
    }
  }
  assert.equal(calls.length, 0);
  const response = await request('/obtenerUsuariosNomina', {
    range: 1, method: 'POST', body: { mail: 'other@example.com' }
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).usuario, 'UPREVIEW');
  assert.deepEqual(calls, [{ name: 'obtener_usuarios_nomina', params: { p_mail: 'other@example.com' } }]);
});

test('agent searches cannot use JSON field names to retrieve the whole ticketera', async () => {
  for (const [service, id, tool, alternate] of [
    ['ONBOARDING', 3, { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }, null],
    ['VENTAS', 2, { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }, '/obtenerTicketsVentas'],
    ['DEGRA', 4, { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }, '/obtenerTicketsDegra']
  ]) {
    tools = [tool];
    listResult = [
      { id: 21, tipo_ticketera: id, email: 'user@example.com',
        ticket: { dni_cliente: '12345678' }, imagenes: [{ ruta_archivo: 'matched.png' }] },
      { id: 22, tipo_ticketera: id, email: 'other@example.com',
        ticket: { dni_cliente: '87654321' }, imagenes: [{ ruta_archivo: 'other.png' }] }
    ];
    for (const path of [`/obtenerTickets?servicio=${service}&`, ...(alternate ? [`${alternate}?`] : [])]) {
      signedPaths = [];
      const byKey = await request(`${path}p_busqueda=email`);
      assert.equal(byKey.status, 200);
      assert.deepEqual(await byKey.json(), []);
      assert.deepEqual(signedPaths, []);
      const byValue = await request(`${path}p_busqueda=12345678`);
      assert.equal(byValue.status, 200);
      const tickets = await byValue.json();
      assert.deepEqual(tickets.map((ticket) => ticket.id), [21]);
      assert.deepEqual(tickets[0].imagenes, [{ ruta_archivo: 'matched.png' }]);
      assert.deepEqual(signedPaths, []);
    }
  }
});

test('personal scope filters cases and their attachments by JWT email without signing images', async () => {
  for (const [service, id, tool] of [
    ['ONBOARDING', 3, { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }],
    ['VENTAS', 2, { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }],
    ['DEGRA', 4, { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }]
  ]) {
    tools = [tool];
    listResult = [
      { id: 21, tipo_ticketera: id, email: ' REAL@example.com ', imagenes: [{ ruta_archivo: 'mine.png' }] },
      { id: 22, tipo_ticketera: id, email: 'other@example.com', imagenes: [{ ruta_archivo: 'other.png' }] }
    ];
    signedPaths = [];
    const response = await request(`/obtenerTickets?servicio=${service}&scope=mine&email=other@example.com`);
    assert.equal(response.status, 200);
    const tickets = await response.json();
    assert.deepEqual(tickets.map((ticket) => ticket.id), [21]);
    assert.deepEqual(tickets[0].imagenes, [{ ruta_archivo: 'mine.png' }]);
    assert.deepEqual(signedPaths, []);
  }
});

test('rejects rows from another ticketera without signing attachments, including alternate listing routes', async () => {
  tools = [{ id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }];
  listResult = [{ id: 21, tipo_ticketera: 3, imagenes: [{ ruta_archivo: 'forbidden.png' }] }];
  for (const path of ['/obtenerTickets?servicio=VENTAS&p_busqueda=12345', '/obtenerTicketsVentas?p_busqueda=12345']) {
    assert.equal((await request(path)).status, 502);
  }
  assert.deepEqual(signedPaths, []);
});

test('BO and Development may update cases but never outside the actual ticketera', async () => {
  tools = [{ id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' }];
  for (const range of [1, 5]) {
    caseType = 3;
    const options = { range, method: 'PATCH',
      body: { caso_id: 23, estado: 'Resuelto', observacion: 'Seguimiento' } };
    assert.equal((await request('/actualizarEstadoTicketera', options)).status, 200);
    caseType = 2;
    assert.equal((await request('/actualizarEstadoTicketera', options)).status, 403);
  }
});

test('passes the dropdown state text unchanged and rejects internal codes in every ticketera', async () => {
  const scenarios = [
    ['/actualizarEstadoTicketera', 3, { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' },
      ['En gestión', 'Reportado', 'Resuelto', 'Cancelado Duplicado', 'Cancelado No Corresponde'],
      ['en_curso', 'pendiente', 'resuelto', 'cancelado_duplicado', '❌ Cancelado Duplicado', 'en gestion']],
    ['/actualizarEstadoTicketeraDegra', 4, { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' },
      ['En gestión', 'Reportado', 'Resuelto', 'Cancelado Duplicado', 'Cancelado No Corresponde'],
      ['en_curso', 'pendiente', 'resuelto', 'cancelado_no_corresponde', '🚫 Cancelado No Corresponde']],
    ['/actualizarEstadoTicketeraVentas', 2, { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' },
      ['Reportado', 'Cerrado OK', 'No corresponde', 'No corresponde duplicado', 'Derivación incorrecta'],
      ['cerrado ok', 'reportado', 'derivacion incorrecta', 'Derivacion incorrecta']]
  ];
  for (const [path, type, tool, accepted, rejected] of scenarios) {
    tools = [tool];
    caseType = type;
    for (const estado of accepted) {
      calls = [];
      const response = await request(path, { method: 'PATCH', range: 5,
        body: { caso_id: 23, estado, observacion: 'Cambio', numero_it: 'IT-1' } });
      assert.equal(response.status, 200, `${path} ${estado}`);
      assert.equal(calls.find(({ name }) => name === 'actualizar_estado_ticketera').params.p_estado, estado);
    }
    for (const estado of rejected) {
      calls = [];
      const response = await request(path, { method: 'PATCH', range: 5,
        body: { caso_id: 23, estado, observacion: 'Cambio', numero_it: 'IT-1' } });
      assert.equal(response.status, 400, `${path} ${estado}`);
      assert.equal(calls.some(({ name }) => name === 'actualizar_estado_ticketera'), false);
    }
  }
});

test('updates Sales without an IT number through the Sales RPC, preserving optional fields and literal states', async () => {
  tools = [{ id_herramienta: 11, nombre: 'TICKETERA_VENTAS' }];
  caseType = 2;
  const updates = [
    ...['Reportado', 'Cerrado OK', 'No corresponde', 'No corresponde duplicado', 'Derivación incorrecta']
      .map((estado) => ({ estado })),
    { observacion: 'Seguimiento sin cambiar estado' },
    { estado: 'Cerrado OK', observacion: 'Caso resuelto' }
  ];
  for (const update of updates) {
    calls = [];
    const response = await request('/actualizarEstadoTicketeraVentas', {
      method: 'PATCH', range: 5, body: { caso_id: 23, ...update }
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(calls.find(({ name }) => name === 'actualizar_ticket_ventas'), {
      name: 'actualizar_ticket_ventas',
      params: {
        p_caso_id: 23,
        p_email: 'real@example.com',
        p_observacion: update.observacion || null,
        p_estado_nuevo: update.estado || null
      }
    });
    assert.equal(calls.some(({ name }) => name === 'actualizar_estado_ticketera'), false);
  }
});

test('does not execute the old unscoped statistics RPC even with every tool', async () => {
  tools = [
    { id_herramienta: 10, nombre: 'TICKETERA_ONBOARDING' },
    { id_herramienta: 11, nombre: 'TICKETERA_VENTAS' },
    { id_herramienta: 12, nombre: 'TICKETERA_ABONO_DEGRA' }
  ];
  assert.equal((await request('/tickets/statistics', { range: 1 })).status, 410);
  assert.deepEqual(calls, []);
});

test('blocks every ticketera surface before business RPCs for users without assignments', async () => {
  const paths = [
    ['GET', '/tickets/summary'], ['GET', '/tickets/statistics'], ['GET', '/tickets'],
    ['GET', '/tickets/00000000-0000-4000-8000-000000000001'],
    ['GET', '/tickets/00000000-0000-4000-8000-000000000001/attachments/0/download'],
    ['POST', '/tickets'], ['PATCH', '/tickets/00000000-0000-4000-8000-000000000001/state'],
    ['GET', '/obtenerTickets'], ['GET', '/obtenerTicketsVentas'], ['GET', '/obtenerTicketsDegra'],
    ['POST', '/crearTicketera'], ['POST', '/crearTicketeraTicket'], ['POST', '/crearIT'], ['POST', '/crearTicketeraTicketVentas'],
    ['POST', '/crearTicketeraTicketDegra'], ['PATCH', '/actualizarEstadoTicketera'],
    ['PATCH', '/actualizarEstadoTicketeraVentas'], ['PATCH', '/actualizarEstadoTicketeraDegra'],
    ['POST', '/subirImagenesTicketera'], ['GET', '/lideresTck'],
    ['GET', '/lideresTicketera?p_ticketera=VENTAS'], ['POST', '/tickets/analytics'],
    ['POST', '/tickets/analytics/detail'], ['POST', '/tickets/analytics/export'], ['POST', '/tickets/analytics/teams'],
    ['GET', '/alertas-operativas?servicio=VENTAS']
  ];
  for (const [method, path] of paths) {
    assert.equal((await request(path, { method, range: 5 })).status, 403, path);
  }
  assert.ok(calls.every(({ name }) => name === 'obtener_herramientas_usuario'));
});

test('prevents cross-ticketera cases and leader lookups even when another tool is granted', async () => {
  tools = [{ id_herramienta: 10, nombre: 'Ticketera_ONBOARDING' }];
  caseType = 'VENTAS';
  assert.equal((await request('/actualizarEstadoTicketera', {
    method: 'PATCH', range: 5, body: { caso_id: 1, estado: 'Resuelto', observacion: 'test' }
  })).status, 403);
  assert.equal((await request('/lideresTicketera?p_ticketera=VENTAS')).status, 403);
  const form = new FormData();
  form.append('caso_id', '1');
  form.append('imagenes', new Blob(['image'], { type: 'image/png' }), 'test.png');
  assert.equal((await request('/subirImagenesTicketera', { method: 'POST', form })).status, 403);
  assert.ok(calls.every(({ name }) => name === 'obtener_herramientas_usuario'));
});

test('global legacy statistics are not exposed to a single ticketera', async () => {
  tools = [{ id_herramienta: 10, nombre: 'Ticketera_ONBOARDING' }];
  assert.equal((await request('/tickets/statistics')).status, 403);
});

test('does not impose ticketera permissions on unrelated API routes', async () => {
  assert.equal((await request('/historico-test')).status, 200);
  assert.equal(calls.length, 0);
});
