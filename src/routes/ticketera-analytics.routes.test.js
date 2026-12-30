const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const databasePath = require.resolve('../config/database');
const originalDatabase = require.cache[databasePath];
let result;
let calls = [];
let missingCases = [];
let missingError = null;
let missingFilters = [];
let diagnostics;
const missingQuery = {
  select: () => missingQuery,
  eq: (column, value) => { missingFilters.push({ column, value }); return missingQuery; },
  is: () => missingQuery,
  in: (column, values) => { missingFilters.push({ column, values }); return missingQuery; },
  then: (resolve, reject) => Promise.resolve({ data: missingCases, error: missingError }).then(resolve, reject)
};
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { supabase: { schema: () => ({ from: () => missingQuery }), rpc: async (name, params) => {
    calls.push({ name, params });
    if (result instanceof Error) throw result;
    return result;
  } } }
};
const router = require('./ticketera-analytics.routes');
if (originalDatabase) require.cache[databasePath] = originalDatabase;
else delete require.cache[databasePath];

let server;
let base;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    res.on('finish', () => { diagnostics = { type: res.locals.securityErrorType, context: res.locals.securityContext }; });
    if (req.headers['x-test-range']) req.user = { rango: req.headers['x-test-range'], email: 'user@example.com' };
    // Permission middleware has its own integration matrix; these tests focus on analytics.
    if (['0', '1', '2', '3', '4', '5'].includes(req.headers['x-test-range'])) {
      req.ticketeraAccess = (req.headers['x-test-services'] || 'ONBOARDING').split(',')
        .map((ticketera) => ({ ticketera }));
    }
    next();
  });
  app.use(router);
  server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((resolve) => server.close(resolve)); });

async function post(body, range = '2', detail = false, exporting = false, services = 'ONBOARDING') {
  return fetch(`${base}/tickets/analytics${exporting ? '/export' : detail ? '/detail' : ''}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-services': services,
      ...(range ? { 'x-test-range': range } : {}) },
    body: JSON.stringify(body)
  });
}

test('export uses the same authenticated metrics permission and does not accept pagination or selection', async () => {
  for (const range of ['0', '', 'invalid', '7']) {
    calls = [];
    assert.equal((await post({}, range, false, true)).status, range ? 403 : 401);
    assert.equal(calls.length, 0);
  }
  for (const body of [{ pagina: 1 }, { tamano: 100 }, { dimension: 'estado' }, { ignored: true }]) {
    calls = [];
    assert.equal((await post(body, '2', false, true)).status, 400);
    assert.equal(calls.length, 0);
  }
});

test('export returns all rows and columns, using applied filters without detail pagination', async () => {
  const items = Array.from({ length: 125 }, (_, index) => ({
    'analitica.caso_id': index + 1, 'caso.email_cliente': `cliente${index}@example.com`,
    historial_observaciones: [{ observacion: 'Prueba' }]
  }));
  const payload = { analitica: { kpis: {}, distribuciones: {}, volumen: [] },
    columnas: ['analitica.caso_id', 'caso.email_cliente', 'historial_observaciones'], items, total: 125 };
  result = { data: payload, error: null };
  const response = await post({ desde: '2026-10-01', hasta: '2026-10-24', lideres: ['A'],
    canales: ['digital'], tipos: ['ticket', 'itracker'], estados: ['resuelto'],
    granularidad: 'semana', zona_horaria: 'UTC' }, '5', false, true);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), payload);
  assert.deepEqual(calls.at(-1), { name: 'exportar_analitica_ticketera_multi', params: {
    p_servicio: 'ONBOARDING',
    p_desde: '2026-10-01', p_hasta: '2026-10-24', p_lideres: ['A'], p_canales: ['digital'],
    p_tipos: ['ticket', 'itracker'], p_estados: ['resuelto'], p_granularidad: 'semana', p_zona_horaria: 'UTC'
  } });
});

test('export rejects missing rows, duplicate headers and malformed payloads rather than returning partial data', async () => {
  const valid = { analitica: { kpis: {}, distribuciones: {}, volumen: [] },
    columnas: ['id'], items: [{ id: 1 }], total: 1 };
  for (const payload of [
    { ...valid, total: 2 }, { ...valid, columnas: ['id', 'id'] },
    { ...valid, columnas: [] }, { ...valid, items: [null] },
    { ...valid, items: [{ other: 1 }] }, { ...valid, analitica: null }
  ]) {
    result = { data: payload, error: null };
    assert.equal((await post({}, '2', false, true)).status, 502);
  }
  result = { data: null, error: { code: 'PGRST202', message: 'Missing function' } };
  assert.equal((await post({}, '2', false, true)).status, 500);
});

test('JWT profile must allow metrics; rango 0 and missing/invalid profiles cannot call RPC', async () => {
  for (const range of ['0', '', 'invalid', '7']) {
    calls = [];
    assert.equal((await post({}, range)).status, range ? 403 : 401);
    assert.equal(calls.length, 0);
  }
});

test('multiple filters are passed as RPC arguments; null date means no limit', async () => {
  result = { data: { kpis: {}, distribuciones: {}, volumen: [] }, error: null };
  const response = await post({ desde: null, hasta: '2026-10-22',
    lideres: ['A', 'B'], canales: ['digital', 'telefonico'], tipos: ['ticket'], estados: [],
    granularidad: 'semana', zona_horaria: 'America/Argentina/Buenos_Aires' });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.at(-1), {
    name: 'obtener_analitica_ticketera_multi',
    params: { p_servicio: 'ONBOARDING', p_hasta: '2026-10-22', p_lideres: ['A', 'B'],
      p_canales: ['digital', 'telefonico'], p_tipos: ['ticket'], p_estados: [],
      p_granularidad: 'semana', p_zona_horaria: 'America/Argentina/Buenos_Aires' }
  });
});

test('invalid filter shapes are rejected before contacting Supabase', async () => {
  for (const body of [[], { lideres: 'A' }, { canales: [null] }, { estados: [''] },
    { ignored: 'value' }, { desde: {} }, { lideres: Array(201).fill('A') }]) {
    calls = [];
    assert.equal((await post(body)).status, 400);
    assert.equal(calls.length, 0);
  }
});

test('detail passes the selection and pagination, without granularity', async () => {
  result = { data: { items: [], total: 0, pagina: 2, tamano: 20 }, error: null };
  const response = await post({ dimension: 'submotivo', valor: 'Otros', motivo: 'delivery',
    pagina: 2, tamano: 20, granularidad: 'auto' }, '5', true);
  assert.equal(response.status, 200);
  assert.deepEqual(calls.at(-1), { name: 'obtener_detalle_analitica_ticketera_multi',
    params: { p_servicio: 'ONBOARDING', p_dimension: 'submotivo', p_valor: 'Otros', p_motivo: 'delivery', p_pagina: 2, p_tamano: 20 } });
  for (const body of [{ pagina: 0 }, { tamano: 101 }, { pagina: 1.5 }]) {
    assert.equal((await post(body, '2', true)).status, 400);
  }
});

test('database validation errors and malformed responses surface as failures', async () => {
  result = { data: null, error: { code: '22023', message: 'Fecha inicial inválida.' } };
  const invalid = await post({});
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'Fecha inicial inválida.');
  result = { data: [], error: null };
  assert.equal((await post({})).status, 502);
  result = { data: { items: 'invalid' }, error: null };
  assert.equal((await post({}, '2', true)).status, 502);
});

test('database timeouts return a useful 504 without exposing database internals', async () => {
  result = { data: null, error: { code: '57014', message: 'canceling statement due to statement timeout',
    details: 'internal query details' } };
  for (const mode of ['summary', 'detail', 'export']) {
    const response = await post({ servicio: 'DEGRA', desde: '2026-12-01', hasta: '2026-12-29',
      lideres: ['Private leader'] }, '5', mode === 'detail', mode === 'export', 'DEGRA');
    assert.equal(response.status, 504);
    assert.deepEqual(await response.json(), {
      error: 'La consulta demoró demasiado. Reducí el rango de fechas o reintentá.',
      code: 'ANALYTICS_TIMEOUT'
    });
    assert.equal(diagnostics.type, 'database_timeout');
    assert.equal(diagnostics.context.consulta.codigo, '57014');
    assert.equal(diagnostics.context.consulta.desde, '2026-12-01');
    assert.equal(diagnostics.context.consulta.hasta, '2026-12-29');
    assert.equal(diagnostics.context.consulta.filtros_seleccionados.lideres, 1);
    assert.ok(Number.isInteger(diagnostics.context.consulta.duracion_ms));
    assert.doesNotMatch(JSON.stringify(diagnostics), /Private leader|internal query details/);
  }
  const teams = await fetch(`${base}/tickets/analytics/teams`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-range': '5', 'x-test-services': 'DEGRA' },
    body: JSON.stringify({ servicio: 'DEGRA' })
  });
  assert.equal(teams.status, 504);
});

test('timeouts thrown by the client or by the missing-date query are also handled', async () => {
  result = Object.assign(new Error('Internal timeout'), { code: '57014' });
  assert.equal((await post({})).status, 504);
  result = { data: { kpis: {}, distribuciones: {}, volumen: [],
    calidad_datos: { sin_fecha_carga: 1 } }, error: null };
  missingError = { code: '57014', message: 'Internal timeout' };
  try {
    const response = await post({});
    assert.equal(response.status, 504);
    assert.equal(diagnostics.context.consulta.etapa, 'diagnostico_fechas');
    assert.equal(diagnostics.type, 'database_timeout');
  } finally {
    missingError = null;
  }
});

test('missing dates include ticket identifiers and exclusion flags respecting applied filters', async () => {
  missingCases = [
    { caso_id: 28, id_tck: 'TCK-28', estado: 'pendiente_bo' },
    { caso_id: 29, id_tck: 'TCK-29', estado: 'resuelto' }
  ];
  missingFilters = [];
  result = { data: { kpis: {}, distribuciones: {}, volumen: [],
    calidad_datos: { sin_fecha_carga: 2 } }, error: null };
  const response = await post({ desde: '2026-10-01', lideres: ['A'],
    canales: ['digital'], tipos: ['ticket'], estados: ['pendiente_bo'] });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).calidad_datos.casos_sin_fecha, [
    { caso_id: 28, id_tck: 'TCK-28', excluido_por_fechas: true },
    { caso_id: 29, id_tck: 'TCK-29', excluido_por_fechas: false }
  ]);
  assert.deepEqual(missingFilters, [
    { column: 'tipo_ticketera', value: 3 },
    { column: 'lider', values: ['A'] }, { column: 'canal', values: ['digital'] },
    { column: 'tipo', values: ['ticket'] }
  ]);
  const unbounded = await post({});
  assert.ok((await unbounded.json()).calidad_datos.casos_sin_fecha.every((item) => !item.excluido_por_fechas));
});

test('all endpoints authorize the requested service without requiring ONBOARDING', async () => {
  for (const servicio of ['ONBOARDING', 'VENTAS', 'DEGRA']) {
    for (const mode of ['summary', 'detail', 'export']) {
      result = { data: mode === 'detail' ? { items: [], total: 0 }
        : mode === 'export' ? { analitica: { kpis: {}, distribuciones: {}, volumen: [] },
          columnas: ['id'], items: [], total: 0 }
        : { kpis: {}, distribuciones: {}, volumen: [] }, error: null };
      calls = [];
      assert.equal((await post({ servicio }, '2', mode === 'detail', mode === 'export', servicio)).status, 200);
      assert.equal(calls.at(-1).params.p_servicio, servicio);
      calls = [];
      const other = servicio === 'VENTAS' ? 'DEGRA' : 'VENTAS';
      assert.equal((await post({ servicio: other }, '2', mode === 'detail', mode === 'export', servicio)).status, 403);
      assert.equal(calls.length, 0);
    }
  }
});

test('service aliases normalize and invalid services never call Supabase', async () => {
  result = { data: { kpis: {}, distribuciones: {}, volumen: [] }, error: null };
  for (const [alias, servicio] of [[' onbo ', 'ONBOARDING'], ['abono', 'DEGRA'], ['ABONO/DEGRA', 'DEGRA']]) {
    assert.equal((await post({ servicio: alias }, '2', false, false, servicio)).status, 200);
    assert.equal(calls.at(-1).params.p_servicio, servicio);
  }
  for (const servicio of [null, '', [], {}, 2, 'SOPORTE']) {
    calls = [];
    assert.equal((await post({ servicio })).status, 400);
    assert.equal(calls.length, 0);
  }
});

test('missing-date diagnostics are restricted to each requested ticketera', async () => {
  missingCases = [];
  for (const [servicio, id] of [['VENTAS', 2], ['DEGRA', 4]]) {
    missingFilters = [];
    result = { data: { kpis: {}, distribuciones: {}, volumen: [],
      calidad_datos: { sin_fecha_carga: 1 } }, error: null };
    assert.equal((await post({ servicio }, '5', false, false, servicio)).status, 200);
    assert.deepEqual(missingFilters, [{ column: 'tipo_ticketera', value: id }]);
  }
});

test('teams summary uses applied filters without granularity and validates its shape', async () => {
  const payload = { total: { total: 3 }, equipos: [{ lider: 'A', total: 3, agentes: [{ usuario: 'U1', total: 3 }] }],
    agentes: [{ usuario: 'U1', equipos: ['A'], total: 3 }] };
  result = { data: payload, error: null };
  const teams = (body, range = '2', services = 'ONBOARDING') => fetch(`${base}/tickets/analytics/teams`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-services': services,
      ...(range ? { 'x-test-range': range } : {}) },
    body: JSON.stringify(body)
  });
  calls = [];
  const response = await teams({ servicio: 'VENTAS', desde: '2026-10-01', lideres: ['A'], tipos: ['itracker'],
    granularidad: 'mes' }, '5', 'VENTAS');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), payload);
  assert.deepEqual(calls, [{ name: 'obtener_equipos_agentes_ticketera_multi', params: {
    p_servicio: 'VENTAS', p_desde: '2026-10-01', p_lideres: ['A'], p_tipos: ['itracker'] } }]);
  calls = [];
  assert.equal((await teams({ pagina: 1 })).status, 400);
  assert.equal((await teams({ servicio: 'DEGRA' })).status, 403);
  assert.equal((await teams({}, '0')).status, 403);
  assert.equal(calls.length, 0);
  for (const data of [{ equipos: [], agentes: [] }, { ...payload, equipos: [{ lider: 'A' }] }, { ...payload, agentes: null }]) {
    result = { data, error: null };
    assert.equal((await teams({})).status, 502);
  }
});
