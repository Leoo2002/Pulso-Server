const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const databasePath = require.resolve('../config/database');
const originalDatabase = require.cache[databasePath];
let calls = [];
let result;
let resolverRpc;
require.cache[databasePath] = {
  id: databasePath, filename: databasePath, loaded: true,
  exports: { supabase: { rpc: (name, params) => {
    calls.push({ name, params });
    return { abortSignal: signal => resolverRpc(signal) };
  } } }
};
const router = require('./metricas.routes');
if (originalDatabase) require.cache[databasePath] = originalDatabase;
else delete require.cache[databasePath];

let server;
let base;
beforeEach(() => { resolverRpc = async () => result; });
before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers['x-test-range']) req.user = {
      rango: req.headers['x-test-range'],
      segmento: (req.headers['x-test-services'] || 'SOPORTE-RRSS,ONBOARDING').split(','),
      lider: req.headers['x-test-leader'] ?? 'LIDER A',
      herramientas: req.headers['x-test-no-kpi-tool'] ? [] : [{ id_herramienta: 6, nombre: 'KPI' }]
    };
    next();
  });
  app.use(router);
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise(resolve => server.close(resolve)); });

const filtros = { servicio: 'SOPORTE-RRSS', fecha_desde: '2026-09-01', fecha_hasta: null };
test('multiple KPI filters use the new RPC while preserving the original route contract', async () => {
  result = { data: { periodo: {}, general: {}, subareas: [] }, error: null };
  calls = [];
  const body = { servicio: '', fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_servicios: [' A ', 'B'], filtro_subareas: [' HOGAR '],
    filtro_lideres: [' LIDER A '],
    filtro_agentes: [{ tipo: 'nombre', valor: ' AGENTE ', lider: ' LIDER A ', jefe: ' JEFE ' }] };
  const response = await post(body, '0', '', '/kpis/rel');
  assert.equal(response.status, 200);
  assert.equal(calls.at(-1).name, 'consultar_rel_multiple');
  assert.deepEqual(calls.at(-1).params.filtro_servicios, ['A', 'B']);
  assert.deepEqual(calls.at(-1).params.filtro_subareas, ['HOGAR']);
  assert.deepEqual(calls.at(-1).params.filtro_lideres, ['LIDER A']);
  assert.deepEqual(calls.at(-1).params.filtro_agentes,
    [{ tipo: 'nombre', valor: 'AGENTE', lider: 'LIDER A', jefe: 'JEFE' }]);
  assert.equal(calls.at(-1).params.filtro_servicio, null);
});

test('multiple FCR and NPS details forward filtering and global pagination to their own RPC', async () => {
  const body = { servicio: '', fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_servicios: ['A', 'B'], filtro_lideres: ['LIDER A', 'LIDER B'],
    filtro_agentes: [{ tipo: 'id', valor: '12', lider: 'LIDER A' }], pagina: 2, tamano_pagina: 25 };
  for (const [ruta, nombre, resultado] of [
    ['/kpis/fcr/detalle', 'consultar_fcr_detalle_multiple', { servicio: '', total: 0, pagina: 2, registros: [] }],
    ['/kpis/nps/detalle', 'consultar_nps_detalle_multiple', { total: 0, pagina: 2, encuestas: [] }]
  ]) {
    result = { data: { periodo: {}, ...resultado }, error: null };
    const response = await post(body, '0', '', ruta);
    assert.equal(response.status, 200);
    assert.equal(calls.at(-1).name, nombre);
    assert.equal(calls.at(-1).params.pagina, 2);
    assert.equal(calls.at(-1).params.tamano_pagina, 25);
    assert.deepEqual(calls.at(-1).params.filtro_agentes, body.filtro_agentes);
    assert.equal('filtro_empleado_id' in calls.at(-1).params, false);
    assert.equal('filtro_servicio' in calls.at(-1).params, false);
  }
});

test('multiple filters reject malformed or ambiguous identities without querying the database', async () => {
  const body = { servicio: '', fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_servicios: ['A'], filtro_agentes: [{ tipo: 'id', valor: '12', lider: 'LIDER A' }] };
  for (const invalid of [
    { ...body, filtro_servicios: [''] },
    { ...body, filtro_lideres: 'LIDER A' },
    { ...body, servicio: 'B' },
    { ...body, filtro_agentes: [{ tipo: 'id', valor: '2147483648', lider: 'LIDER A' }] },
    { ...body, filtro_agentes: [{ tipo: 'nombre', valor: 'ANA', lider: 'LIDER A' }] },
    { ...body, filtro_agentes: [{ tipo: 'id', valor: '12', lider: 'LIDER A', otro: true }] }
  ]) {
    calls = [];
    assert.equal((await post(invalid, '0', '', '/kpis/rel')).status, 400);
    assert.equal(calls.length, 0);
  }
});

test('multiple productivity requests isolate cache entries and report missing migrations', async () => {
  const body = { servicio: '', fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_servicios: ['SERVICIO A'], filtro_lideres: ['LIDER A'] };
  result = { data: { periodo: {}, general: {}, subareas: [] }, error: null };
  calls = [];
  assert.equal((await post(body, '0', '', '/kpis/productividad/unificada', undefined, false)).status, 200);
  assert.equal((await post(body, '0', '', '/kpis/productividad/unificada', undefined, false)).status, 200);
  assert.equal(calls.length, 1);
  assert.equal((await post({ ...body, filtro_lideres: ['LIDER B'] },
    '0', '', '/kpis/productividad/unificada', undefined, false)).status, 200);
  assert.equal(calls.length, 2);
  result = { data: null, error: { code: 'PGRST202', message: 'Missing function' } };
  const respuesta = await post(body, '0', '', '/kpis/productividad/unificada');
  assert.equal(respuesta.status, 503);
  assert.match((await respuesta.json()).error, /funciones necesarias/);
});

function payload(servicio = 'SOPORTE-RRSS', lider = 'LIDER A') {
  return { servicio, fuente: 'mensual', periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { cxh: 2.5 }, por_lider: [{ lider, agentes: [] }] };
}
function tmoPayload(servicio = 'SOPORTE') {
  const general = { cantidad_registros: 1, atendidas: 1, salientes: 0, acd_segundos: 30,
    hold_segundos: 0, acw_segundos: 5, tiempo_total_segundos: 35, tmo_segundos: 35,
    tmo_minutos: 0.58 };
  return { fuente: 'metricas_telecom.tmo', servicio, fecha_desde: '2026-09-01',
    fecha_hasta: '2026-09-30', filtros: { empleado_id: null, legajo: null, lider: null },
    general: { ...general, talk_saliente_segundos: 0 }, por_filtro_pliego: [],
    por_agente: [], por_lider: [] };
}
function post(body = filtros, rango = '0', lider = 'LIDER A', ruta = '/kpis/productividad', signal, refrescar = true) {
  return fetch(`${base}${ruta}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      ...(rango ? { 'x-test-range': rango } : {}), 'x-test-leader': lider,
      ...(refrescar ? { 'Cache-Control': 'no-cache' } : {}) },
    body: JSON.stringify(body), signal
  });
}

test('scope catalog requires KPI access and returns unique historical subarea-service pairs only', async () => {
  result = { data: [
    { subarea: ' HOGAR ', servicio: 'CUSTOMER HOGAR', mes: '2026-01-01', resultado: '91%' },
    { subarea: 'HOGAR', servicio: 'CUSTOMER HOGAR', mes: '2026-11-01' },
    { subarea: 'MOVIL', servicio: 'CUSTOMER ONBOARDING' },
    { subarea: null, servicio: 'SIN SUBAREA' }
  ], error: null };
  calls = [];
  assert.equal((await fetch(`${base}/kpis/alcances`)).status, 401);
  assert.equal((await fetch(`${base}/kpis/alcances`, { headers: { 'x-test-range': '0', 'x-test-no-kpi-tool': '1' } })).status, 403);
  assert.equal(calls.length, 0);
  const respuesta = await fetch(`${base}/kpis/alcances`, { headers: { 'x-test-range': '0' } });
  assert.equal(respuesta.status, 200);
  assert.equal(respuesta.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await respuesta.json(), [
    { subarea: 'HOGAR', servicio: 'CUSTOMER HOGAR' }, { subarea: 'MOVIL', servicio: 'CUSTOMER ONBOARDING' }
  ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'consultar_kpis_alcances');
});

test('scope catalog reports invalid RPC responses and database errors', async () => {
  result = { data: [{ subarea: 42, servicio: 'SOPORTE-RRSS' }], error: null };
  assert.equal((await fetch(`${base}/kpis/alcances`, { headers: { 'x-test-range': '0' } })).status, 502);
  result = { data: null, error: { code: '57014', message: 'timeout' } };
  const respuesta = await fetch(`${base}/kpis/alcances`, { headers: { 'x-test-range': '0' } });
  assert.equal(respuesta.status, 504);
  assert.match((await respuesta.json()).error, /alcances/);
});

test('AC forwards all eleven named RPC arguments including null filters without mixing families', async () => {
  const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { hogar: { ac_pct: 20 }, movil: { ac_pct: 3 } }, subareas: [] };
  result = { data, error: null };
  const respuesta = await post({ ...filtros, servicio: '', fecha_hasta: '2026-09-30' }, '0', '', '/kpis/ac');
  assert.equal(respuesta.status, 200);
  assert.deepEqual(await respuesta.json(), { ...data, servicio: '' });
  assert.deepEqual(calls.at(-1), { name: 'consultar_ac', params: {
    filtro_servicio: null, fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_area: null, filtro_subarea: null, filtro_canalidad: null, filtro_jefe: null,
    filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null, filtro_lider: null
  } });
  await post({ ...filtros, servicio: ' CUSTOMER HOGAR ', filtro_empleado_id: 12,
    filtro_lider: ' LIDER A ', filtro_area: ' AREA ', filtro_subarea: ' HOGAR ',
    filtro_canal: ' DIGITAL ', filtro_canalidad: ' DIGITAL ', filtro_jefe: ' JEFE A ' }, '0', '', '/kpis/ac');
  assert.deepEqual(calls.at(-1).params, {
    filtro_servicio: 'CUSTOMER HOGAR', fecha_desde: '2026-09-01', fecha_hasta: null,
    filtro_area: 'AREA', filtro_subarea: 'HOGAR', filtro_canalidad: 'DIGITAL', filtro_jefe: 'JEFE A',
    filtro_canal: 'DIGITAL', filtro_empleado_id: 12, filtro_legajo: null, filtro_lider: 'LIDER A'
  });
});

test('AC rejects invalid inputs and exposes session, RPC and response errors', async () => {
  for (const body of [{ ...filtros, filtro_agente: 'UNSUPPORTED' },
    { ...filtros, filtro_empleado_id: 1, filtro_legajo: 'U1' },
    { ...filtros, filtro_jefe: 42 }, { ...filtros, fecha_hasta: '2026-08-01' }]) {
    calls = [];
    assert.equal((await post(body, '0', '', '/kpis/ac')).status, 400);
    assert.equal(calls.length, 0);
  }
  assert.equal((await post(filtros, '', '', '/kpis/ac')).status, 401);
  result = { data: null, error: { code: 'P0001', message: 'Rango de fechas no valido.' } };
  const error = await post(filtros, '0', '', '/kpis/ac');
  assert.equal(error.status, 400);
  assert.equal((await error.json()).error, 'Rango de fechas no valido.');
  result = { data: { periodo: {}, general: {} }, error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/ac')).status, 502);
  result = { data: { periodo: { desde: filtros.fecha_desde, hasta: '2026-09-30' }, general: {}, subareas: [] }, error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/ac')).status, 200);
});

test('bajas forwards the eleven RPC arguments and supports unrestricted queries', async () => {
  const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { totalBajas: 6970, totalBase: 142461, bajasPorcentaje: 4.89 }, subareas: [] };
  result = { data, error: null };
  const respuesta = await post({ ...filtros, servicio: '', fecha_hasta: '2026-09-30' }, '0', '', '/kpis/bajas');
  assert.equal(respuesta.status, 200);
  assert.deepEqual(await respuesta.json(), { ...data, servicio: '' });
  assert.deepEqual(calls.at(-1), { name: 'consultar_bajas', params: {
    filtro_servicio: null, fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_area: null, filtro_subarea: null, filtro_canalidad: null, filtro_jefe: null,
    filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null, filtro_lider: null
  } });
  const filtrada = await post({ ...filtros, filtro_canal: ' digital ', filtro_empleado_id: 12,
    filtro_legajo: ' U12 ', filtro_jefe: ' JEFE ', filtro_subarea: ' HOGAR ' }, '0', '', '/kpis/bajas');
  assert.equal(filtrada.status, 200);
  assert.equal(calls.at(-1).params.filtro_canal, 'digital');
  assert.equal(calls.at(-1).params.filtro_empleado_id, 12);
  assert.equal(calls.at(-1).params.filtro_legajo, 'U12');
  assert.equal(calls.at(-1).params.filtro_jefe, 'JEFE');
  calls = [];
  assert.equal((await post({ ...filtros, filtro_canal: 'OTRO' }, '0', '', '/kpis/bajas')).status, 400);
  assert.equal((await post({ ...filtros, filtro_canal: 4 }, '0', '', '/kpis/bajas')).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post(filtros, '', '', '/kpis/bajas')).status, 401);
  result = { data: { periodo: {}, general: {} }, error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/bajas')).status, 502);
});

test('REL forwards organizational filters to the official RPC and reports invalid responses', async () => {
  const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-30' }, general: {}, subareas: [] };
  result = { data, error: null };
  calls = [];
  const respuesta = await post({ ...filtros, servicio: '', fecha_hasta: '2026-09-30',
    filtro_subarea: ' HOGAR ', filtro_canalidad: ' TELEFONICO ', filtro_jefe: ' JEFE ', filtro_lider: ' LIDER ' },
  '0', '', '/kpis/rel');
  assert.equal(respuesta.status, 200);
  assert.deepEqual(calls.at(-1), { name: 'consultar_rel', params: {
    filtro_servicio: null, fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null, filtro_lider: 'LIDER',
    filtro_area: null, filtro_subarea: 'HOGAR', filtro_canalidad: 'TELEFONICO', filtro_jefe: 'JEFE'
  } });
  calls = [];
  assert.equal((await post({ ...filtros, filtro_empleado_id: 1, filtro_legajo: 'A' }, '0', '', '/kpis/rel')).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post(filtros, '', '', '/kpis/rel')).status, 401);
  result = { data: { periodo: {}, general: {} }, error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/rel')).status, 502);
  result = { data: null, error: { code: '57014', message: 'timeout' } };
  assert.equal((await post(filtros, '0', '', '/kpis/rel')).status, 504);
});

test('retransferencia forwards ten arguments without the removed area filter', async () => {
  result = { data: { periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { retransfer_pct: 9.3747 }, subareas: [] }, error: null };
  calls = [];
  const respuesta = await post({ ...filtros, servicio: '', fecha_hasta: '2026-09-30',
    filtro_subarea: ' HOGAR ', filtro_jefe: ' JEFE ', filtro_canalidad: ' TELEFONICO ' }, '0', '', '/kpis/retransferencia');
  assert.equal(respuesta.status, 200);
  assert.deepEqual(calls.at(-1), { name: 'consultar_retransfer', params: {
    filtro_servicio: null, fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null, filtro_lider: null,
    filtro_subarea: 'HOGAR', filtro_canalidad: 'TELEFONICO', filtro_jefe: 'JEFE'
  } });
  calls = [];
  for (const filtro_area of [null, 'AREA']) {
    const area = await post({ ...filtros, filtro_area }, '0', '', '/kpis/retransferencia');
    assert.equal(area.status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal((await post(filtros, '', '', '/kpis/retransferencia')).status, 401);
  assert.equal((await post({ ...filtros, filtro_empleado_id: 1, filtro_legajo: 'U1' }, '0', '', '/kpis/retransferencia')).status, 400);
  result = { data: { periodo: {}, general: {} }, error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/retransferencia')).status, 502);
});

test('unified productivity forwards all eleven RPC arguments and preserves the mixed hierarchy', async () => {
  const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-01' },
    general: { telefonico: { atendidas: 1 }, digital: { total_casos_gxh: 2 } },
    subareas: [{ subarea: 'SOPORTE TECNICO', canalidades: [] }] };
  result = { data, error: null };
  const respuesta = await post({ ...filtros, servicio: '', fecha_hasta: '2026-09-01',
    filtro_subarea: ' SOPORTE TECNICO ', filtro_area: ' ATENCION ', filtro_canalidad: '', filtro_jefe: ' JEFE ' },
  '0', '', '/kpis/productividad/unificada');
  assert.equal(respuesta.status, 200);
  assert.equal(respuesta.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await respuesta.json(), { ...data, servicio: '' });
  assert.deepEqual(calls.at(-1), { name: 'consultar_productividad', params: {
    servicio: null, fecha_desde: '2026-09-01', fecha_hasta: '2026-09-01',
    filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null, filtro_lider: null,
    filtro_subarea: 'SOPORTE TECNICO', filtro_area: 'ATENCION', filtro_canalidad: null, filtro_jefe: 'JEFE'
  } });
  assert.equal((await post({ ...filtros, servicio: '', filtro_canalidad: 'DIGITAL' },
    '0', '', '/kpis/productividad/unificada')).status, 200);
  assert.equal(calls.at(-1).params.filtro_area, null);
});

test('unified productivity rejects missing scopes and invalid organization inputs before querying', async () => {
  for (const body of [{ ...filtros, servicio: '' }, { ...filtros, filtro_subarea: 42 },
    { ...filtros, filtro_area: 'a'.repeat(251) }, { ...filtros, filtro_agente: 'UNSUPPORTED' },
    { ...filtros, filtro_empleado_id: 1, filtro_legajo: 'L1' }]) {
    calls = [];
    assert.equal((await post(body, '0', '', '/kpis/productividad/unificada')).status, 400);
    assert.equal(calls.length, 0);
  }
  assert.equal((await post(filtros, '', '', '/kpis/productividad/unificada')).status, 401);
});

test('KPI server timing measures the RPC wait without changing the response', async () => {
  const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { telefonico: null, digital: null }, subareas: [] };
  result = { data, error: null };
  resolverRpc = async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return result;
  };
  const respuesta = await post(filtros, '0', '', '/kpis/productividad/unificada');
  assert.equal(respuesta.status, 200);
  const timing = respuesta.headers.get('server-timing');
  const mediciones = /^supabase;dur=(\d+\.\d), preparacion;dur=(\d+\.\d)$/.exec(timing);
  assert.ok(mediciones, `Server-Timing inesperado: ${timing}`);
  assert.ok(Number(mediciones[1]) >= 20, 'El tiempo de RPC debe incluir la espera simulada.');
  assert.ok(Number(mediciones[2]) >= 0);
  assert.deepEqual(await respuesta.json(), { ...data, servicio: 'SOPORTE-RRSS' });
});

test('REL reports the measured Supabase wait in Server-Timing', async () => {
  result = { data: { periodo: { desde: '2026-09-01', hasta: '2026-09-30' }, general: {}, subareas: [] }, error: null };
  resolverRpc = async () => {
    await new Promise(resolve => setTimeout(resolve, 30));
    return result;
  };
  const respuesta = await post(filtros, '0', '', '/kpis/rel');
  const medicion = /^supabase;dur=(\d+\.\d), preparacion;dur=\d+\.\d$/.exec(respuesta.headers.get('server-timing'));
  assert.equal(respuesta.status, 200);
  assert.ok(medicion);
  assert.ok(Number(medicion[1]) >= 20);
});

test('KPI endpoints encode requested responses and preserve Unicode, caching and errors', async () => {
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  const data = [
    ['/kpis/productividad', filtros, payload()],
    ['/kpis/productividad/unificada', filtros, { periodo, general: { telefonico: null, digital: null }, subareas: [] }],
    ['/kpis/bajas', filtros, { periodo, general: { totalBajas: 0 }, subareas: [] }],
    ['/kpis/tmo', { ...filtros, servicio: 'SOPORTE', fecha_hasta: periodo.hasta }, tmoPayload()],
    ['/kpis/nps', filtros, { periodo, general: { cantidad_encuestas: 0, cantidad_calificadas: 0, nps: 0 }, por_lider: [] }],
    ['/kpis/nps/textos', filtros, { periodo, sin_etiqueta: 0, por_nota: [], por_etiqueta: [], palabras: ['Atención 😀'] }],
    ['/kpis/nps/detalle', filtros, { periodo, total: 0, pagina: 1, encuestas: [] }],
    ['/kpis/fcr', filtros, { periodo, servicio: filtros.servicio, general: { cantidadRegistros: 0,
      totalInteracciones: 0, totalRecallEfectivo: 0 }, por_lider: [] }],
    ['/kpis/fcr/tabulaciones', filtros, { periodo, servicio: filtros.servicio, total: 0, sin_etiqueta: 0,
      total_con_recall: 0, sin_etiqueta_con_recall: 0, categorias: [] }],
    ['/kpis/fcr/detalle', filtros, { periodo, servicio: filtros.servicio, total: 0, pagina: 1, registros: [] }]
  ];
  for (const [ruta, body, respuesta] of data) {
    result = { data: respuesta, error: null };
    const consultar = () => fetch(`${base}${ruta}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-range': '0',
        'x-test-leader': 'ENCODING TEST', 'X-KPI-Formato': 'base64-json-v1' },
      body: JSON.stringify(body)
    });
    const primera = await consultar();
    assert.equal(primera.status, 200, ruta);
    assert.match(primera.headers.get('vary'), /X-KPI-Formato/i);
    const texto = await primera.text();
    assert.ok(!texto.includes('Atención'), ruta);
    const sobre = JSON.parse(texto);
    assert.equal(sobre.formato, 'base64-json-v1');
    const decoded = JSON.parse(Buffer.from(sobre.datos, 'base64').toString('utf8'));
    assert.deepEqual(decoded, ruta === '/kpis/tmo' || ruta === '/kpis/productividad'
      ? respuesta : { ...respuesta, servicio: body.servicio.toUpperCase() });
    if (ruta === '/kpis/productividad/unificada') {
      const segunda = await consultar();
      assert.equal(segunda.headers.get('x-kpi-cache'), 'HIT');
      assert.deepEqual(await segunda.json(), sobre);
    }
  }
  const fallo = await fetch(`${base}/kpis/fcr`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-range': '0',
      'X-KPI-Formato': 'base64-json-v1' }, body: JSON.stringify({})
  });
  assert.equal(fallo.status, 400);
  assert.match((await fallo.json()).error, /filtros/);
});

test('productivity cache reuses valid responses, isolates sessions and scopes, and honors refresh', async () => {
  const ruta = '/kpis/productividad/unificada';
  const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { telefonico: null, digital: { total_casos_gxh: 1 } }, subareas: [] };
  result = { data, error: null };
  calls = [];
  const consultar = (lider = 'CACHE USER', body = filtros, refrescar = false) =>
    post(body, '0', lider, ruta, undefined, refrescar);
  const primera = await consultar();
  assert.equal(primera.headers.get('x-kpi-cache'), 'MISS');
  const json = await primera.text();
  const segunda = await consultar();
  assert.equal(segunda.headers.get('x-kpi-cache'), 'HIT');
  assert.match(segunda.headers.get('server-timing'), /^cache;dur=\d+\.\d$/);
  assert.equal(segunda.headers.get('cache-control'), 'no-store');
  assert.equal(await segunda.text(), json);
  assert.equal(calls.length, 1);
  assert.equal((await consultar('ANOTHER CACHE USER')).headers.get('x-kpi-cache'), 'MISS');
  assert.equal((await consultar('CACHE USER', { ...filtros, filtro_canalidad: 'DIGITAL' }))
    .headers.get('x-kpi-cache'), 'MISS');
  assert.equal(calls.length, 3);
  result = { data: { ...data, general: { ...data.general, digital: { total_casos_gxh: 2 } } }, error: null };
  const actualizada = await consultar('CACHE USER', filtros, true);
  assert.equal(actualizada.headers.get('x-kpi-cache'), 'MISS');
  assert.equal((await actualizada.json()).general.digital.total_casos_gxh, 2);
  assert.equal(calls.length, 4);
  const nueva = await consultar();
  assert.equal(nueva.headers.get('x-kpi-cache'), 'HIT');
  assert.equal((await nueva.json()).general.digital.total_casos_gxh, 2);
  result = { data: null, error: { code: 'P0001', message: 'Error de prueba' } };
  assert.equal((await consultar('CACHE USER', filtros, true)).status, 400);
  result = { data, error: null };
  assert.equal((await consultar()).headers.get('x-kpi-cache'), 'MISS');
});

test('unified productivity accepts empty branches, surfaces business errors and rejects legacy flat responses', async () => {
  const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { telefonico: null, digital: null }, subareas: [] };
  result = { data, error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/productividad/unificada')).status, 200);
  result = { data: payload(), error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/productividad/unificada')).status, 502);
  result = { data: null, error: { code: 'P0001', message: 'El servicio no pertenece al area o subarea indicada.' } };
  const respuesta = await post(filtros, '0', '', '/kpis/productividad/unificada');
  assert.equal(respuesta.status, 400);
  assert.match((await respuesta.json()).error, /no pertenece/);
});

test('unified productivity reports database statement timeouts as 504 without retrying', async () => {
  result = { data: null, error: {
    code: '57014', details: null, hint: null, message: 'canceling statement due to statement timeout'
  } };
  calls = [];
  const respuesta = await post(filtros, '0', '', '/kpis/productividad/unificada');
  assert.equal(respuesta.status, 504);
  assert.match(respuesta.headers.get('server-timing'), /^supabase;dur=\d+\.\d$/);
  assert.match((await respuesta.json()).error, /productividad.*tiempo de espera de la base de datos/);
  assert.equal(calls.length, 1);
});

test('NPS uses the same validated filters and returns RPC summaries with service context', async () => {
    const data = { periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
      general: { cantidad_encuestas: 1318, cantidad_calificadas: 1288, nps: 58 }, por_lider: [] };
    result = { data, error: null };
    const response = await post({ ...filtros, servicio: ' ONBOARDING ', filtro_canal: ' DIGITAL ',
      filtro_lider: '', filtro_empleado_id: 42 }, '0', '', '/kpis/nps');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { ...data, servicio: 'ONBOARDING' });
    assert.deepEqual(calls.at(-1), { name: 'consultar_nps', params: {
      servicio: 'ONBOARDING', fecha_desde: '2026-09-01', fecha_hasta: null,
      filtro_lider: null, filtro_canal: 'DIGITAL', filtro_empleado_id: 42, filtro_legajo: null
    } });
  });

test('NPS adapts the hierarchy to the requested service without mixing summaries or teams', async () => {
  const general = { cantidad_encuestas: 7720, cantidad_calificadas: 7720, nps: 39.9 };
  const por_lider = [{ lider: 'LIDER A', ...general, agentes: [] }];
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  result = { data: { periodo, general: { cantidad_encuestas: 8000, cantidad_calificadas: 8000, nps: 40 },
    subareas: [{ subarea: 'SOPORTE TECNICO', canalidades: [{ canalidad: 'DIGITAL', servicios: [
      { servicio: 'OTRO', general: {}, por_lider: [] },
      { servicio: 'SOPORTE-RRSS', filtro_pliego_id: 1, area: 'ATENCION', general, por_lider }
    ] }] }] }, error: null };
  const response = await post({ ...filtros, servicio: ' soporte-rrss ', filtro_lider: '' }, '0', '', '/kpis/nps');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { servicio: 'SOPORTE-RRSS', periodo, general, por_lider,
    dimensiones: { area: 'ATENCION', subarea: 'SOPORTE TECNICO', canalidad: 'DIGITAL' } });
  assert.equal(calls.at(-1).params.filtro_lider, null);
});

test('NPS rejects malformed, missing or ambiguous service hierarchies with a visible 502', async () => {
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  const entrada = { servicio: 'SOPORTE-RRSS',
    general: { cantidad_encuestas: 0, cantidad_calificadas: 0, nps: 0 }, por_lider: [] };
  for (const subareas of [
    [null], [{ canalidades: null }], [{ canalidades: [{ servicios: null }] }],
    [{ canalidades: [{ servicios: [null] }] }],
    [{ canalidades: [{ servicios: [{ ...entrada, servicio: 'OTRO' }] }] }],
    [{ subarea: 'SOPORTE', canalidades: [{ canalidad: 'DIGITAL', servicios: [entrada, entrada] }] }],
    [{ subarea: 'SOPORTE', canalidades: [{ canalidad: 'DIGITAL', servicios: [{ ...entrada, por_lider: null }] }] }]
  ]) {
    result = { data: { periodo, subareas }, error: null };
    const response = await post(filtros, '0', '', '/kpis/nps');
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, 'NPS devolvio un formato inesperado.');
  }
});

test('NPS forwards organization filters consistently to summary, texts and survey detail only', async () => {
  const organizacion = { filtro_area: ' ATENCION ', filtro_subarea: ' SOPORTE ',
    filtro_canalidad: ' DIGITAL ', filtro_jefe: ' JEFE ' };
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  for (const [ruta, nombre, data] of [
    ['/kpis/nps', 'consultar_nps', { periodo, general: { cantidad_encuestas: 0, cantidad_calificadas: 0, nps: 0 }, por_lider: [] }],
    ['/kpis/nps/textos', 'consultar_nps_textos', { periodo, sin_etiqueta: 0, por_nota: [], por_etiqueta: [], palabras: [] }],
    ['/kpis/nps/detalle', 'consultar_nps_detalle', { periodo, total: 0, pagina: 1, encuestas: [] }]
  ]) {
    result = { data, error: null };
    assert.equal((await post({ ...filtros, ...organizacion }, '0', '', ruta)).status, 200);
    assert.equal(calls.at(-1).name, nombre);
    assert.deepEqual(calls.at(-1).params, { servicio: filtros.servicio, fecha_desde: filtros.fecha_desde,
      fecha_hasta: null, filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null, filtro_lider: null,
      filtro_area: 'ATENCION', filtro_subarea: 'SOPORTE', filtro_canalidad: 'DIGITAL', filtro_jefe: 'JEFE' });
    for (const campo of Object.keys(organizacion)) {
      calls = [];
      assert.equal((await post({ ...filtros, [campo]: 42 }, '0', '', ruta)).status, 400);
      assert.equal(calls.length, 0);
    }
  }
  assert.equal((await post({ ...filtros, ...organizacion })).status, 400);
});

test('NPS returns a real empty hierarchical result when organization filters match no surveys', async () => {
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  const general = { cantidad_encuestas: 0, cantidad_calificadas: 0, promotores: 0, neutros: 0, detractores: 0, nps: 0 };
  result = { data: { periodo, general, subareas: [] }, error: null };
  const response = await post({ ...filtros, filtro_jefe: 'OTRO' }, '0', '', '/kpis/nps');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { periodo, general, por_lider: [], servicio: filtros.servicio });
  result.data.general = { ...general, cantidad_encuestas: 1 };
  assert.equal((await post(filtros, '0', '', '/kpis/nps')).status, 502);
});

test('NPS accepts area or subarea without a service across summaries, texts and survey pages', async () => {
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  const general = { cantidad_encuestas: 6, cantidad_calificadas: 6, nps: 33.3 };
  const porServicio = { cantidad_encuestas: 3, cantidad_calificadas: 3, nps: 33.3 };
  const entradas = [
    { servicio: 'SOPORTE-RRSS', general: porServicio, por_lider: [] },
    { servicio: 'TECNICA', general: porServicio, por_lider: [] }
  ];
  const jerarquia = { periodo, general, subareas: [{ subarea: 'SOPORTE TECNICO', canalidades: [
    { canalidad: 'DIGITAL', servicios: [entradas[0]] },
    { canalidad: 'TELEFONICO', servicios: [entradas[1]] }
  ] }] };
  for (const scope of [{ filtro_area: 'ATENCION' }, { filtro_subarea: 'SOPORTE TECNICO' }]) {
    for (const [ruta, data] of [
      ['/kpis/nps', jerarquia],
      ['/kpis/nps/textos', { periodo, servicio: null, sin_etiqueta: 0, por_nota: [], por_etiqueta: [], palabras: [] }],
      ['/kpis/nps/detalle', { periodo, servicio: null, total: 0, pagina: 1, encuestas: [] }]
    ]) {
      result = { data, error: null };
      const response = await post({ ...filtros, servicio: '', ...scope }, '0', '', ruta);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.servicio, '');
      assert.equal(calls.at(-1).params.servicio, null);
      assert.equal(calls.at(-1).params[Object.keys(scope)[0]], Object.values(scope)[0]);
      if (ruta === '/kpis/nps') {
        assert.deepEqual(body.general, general);
        assert.deepEqual(body.por_servicio.map(item => item.servicio), ['SOPORTE-RRSS', 'TECNICA']);
        assert.deepEqual(body.por_servicio.map(item => item.dimensiones.canalidad), ['DIGITAL', 'TELEFONICO']);
      }
    }
  }
  result = { data: jerarquia, error: null };
  assert.equal((await post({ fecha_desde: filtros.fecha_desde, filtro_area: 'ATENCION' }, '0', '', '/kpis/nps')).status, 200);
  for (const ruta of ['/kpis/nps', '/kpis/nps/textos', '/kpis/nps/detalle', '/kpis/productividad']) {
    calls = [];
    assert.equal((await post({ ...filtros, servicio: '', filtro_lider: ' ' }, '0', '', ruta)).status, 400);
    assert.equal(calls.length, 0);
  }
});

test('NPS rejects invalid/sessionless requests and exposes failures without success-shaped defaults', async () => {
    for (const [body, rango, status] of [
      [filtros, '', 401], [filtros, '7', 403],
      [{ ...filtros, fecha_desde: '2026-02-30' }, '0', 400],
      [{ ...filtros, filtro_empleado_id: 1, filtro_legajo: 'U1' }, '0', 400]
    ]) {
      calls = [];
      assert.equal((await post(body, rango, '', '/kpis/nps')).status, status);
      assert.equal(calls.length, 0);
    }
    result = { data: null, error: { code: 'P0001', message: 'Servicio sin filtros.' } };
    const response = await post(filtros, '0', '', '/kpis/nps');
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Servicio sin filtros.');
    result = { data: { general: {}, periodo: {}, por_lider: [] }, error: null };
    assert.equal((await post(filtros, '0', '', '/kpis/nps')).status, 502);
  });

test('FCR passes the service under the RPC-specific argument and returns a compact summary', async () => {
  const data = { servicio: 'ONBOARDING', periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    general: { cantidadRegistros: 649, totalInteracciones: 701, totalRecallEfectivo: 133 }, por_lider: [] };
  result = { data, error: null };
  const response = await post({ ...filtros, servicio: ' ONBOARDING ', filtro_canal: ' DIGITAL ',
    filtro_lider: '', filtro_empleado_id: 42 }, '0', '', '/kpis/fcr');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), data);
  assert.deepEqual(calls.at(-1), { name: 'consultar_fcr_resumen', params: {
    filtro_servicio: 'ONBOARDING', fecha_desde: '2026-09-01', fecha_hasta: null,
    filtro_lider: null, filtro_canal: 'DIGITAL', filtro_empleado_id: 42, filtro_legajo: null
  } });
});

test('FCR forwards organization scopes without requiring a service across all compact endpoints', async () => {
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  const organizacion = { filtro_area: ' ATENCION ', filtro_subarea: ' SOPORTE ',
    filtro_canalidad: ' DIGITAL ', filtro_jefe: ' JEFE ' };
  for (const [ruta, nombre, data] of [
    ['/kpis/fcr', 'consultar_fcr_resumen', { general: { cantidadRegistros: 0, totalInteracciones: 0, totalRecallEfectivo: 0 }, por_lider: [] }],
    ['/kpis/fcr/tabulaciones', 'consultar_fcr_tabulaciones', { total: 0, sin_etiqueta: 0, total_con_recall: 0, sin_etiqueta_con_recall: 0, categorias: [] }],
    ['/kpis/fcr/detalle', 'consultar_fcr_detalle', { total: 0, pagina: 1, registros: [] }]
  ]) {
    result = { data: { ...data, periodo, servicio: null }, error: null };
    const response = await post({ ...filtros, servicio: '', ...organizacion }, '0', '', ruta);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).servicio, '');
    assert.equal(calls.at(-1).name, nombre);
    assert.deepEqual(calls.at(-1).params, { filtro_servicio: null, fecha_desde: filtros.fecha_desde,
      fecha_hasta: null, filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null, filtro_lider: null,
      filtro_area: 'ATENCION', filtro_subarea: 'SOPORTE', filtro_canalidad: 'DIGITAL', filtro_jefe: 'JEFE' });
    for (const campo of Object.keys(organizacion)) {
      calls = [];
      assert.equal((await post({ ...filtros, [campo]: 42 }, '0', '', ruta)).status, 400);
      assert.equal(calls.length, 0);
    }
    assert.equal((await post({ ...filtros, servicio: '' }, '0', '', ruta)).status, 400);
    result.data.servicio = 'OTRO';
    assert.equal((await post(filtros, '0', '', ruta)).status, 502);
  }
});

test('FCR detail and tabulations pass pagination, identity and category filters', async () => {
  const periodo = { desde: '2026-09-01', hasta: '2026-09-30' };
  result = { data: { servicio: 'ONBOARDING', periodo, total: 3, pagina: 2, registros: [] }, error: null };
  const detail = await post({ ...filtros, servicio: 'ONBOARDING', filtro_agente: 'AGENTE',
    filtro_jefe: 'JEFE', filtro_recall: 'CON_RECALL', filtro_tab_contacto: 'SEGUNDO',
    filtro_tab_nivel: 2, filtro_tab: ' CONSULTA ', pagina: 2, tamano_pagina: 1 }, '0', '', '/kpis/fcr/detalle');
  assert.equal(detail.status, 200);
  assert.deepEqual(calls.at(-1).params, { filtro_servicio: 'ONBOARDING',
    fecha_desde: '2026-09-01', fecha_hasta: null, filtro_canal: null, filtro_empleado_id: null,
    filtro_legajo: null, filtro_lider: null, filtro_agente: 'AGENTE', filtro_jefe: 'JEFE',
    filtro_recall: 'CON_RECALL', filtro_tab_contacto: 'SEGUNDO', filtro_tab_nivel: 2,
    filtro_tab: 'CONSULTA', pagina: 2, tamano_pagina: 1 });
  result = { data: { servicio: 'ONBOARDING', periodo, total: 3, sin_etiqueta: 2, total_con_recall: 1, sin_etiqueta_con_recall: 1, categorias: [] }, error: null };
  const tabs = await post({ ...filtros, servicio: 'ONBOARDING', filtro_contacto: 'PRIMERO', nivel: 4, limite: 10 },
    '0', '', '/kpis/fcr/tabulaciones');
  assert.equal(tabs.status, 200);
  assert.equal(calls.at(-1).name, 'consultar_fcr_tabulaciones');
  assert.equal(calls.at(-1).params.filtro_contacto, 'PRIMERO');
  assert.equal(calls.at(-1).params.nivel, 4);
  delete result.data.sin_etiqueta_con_recall;
  assert.equal((await post({ ...filtros, servicio: 'ONBOARDING' }, '0', '', '/kpis/fcr/tabulaciones')).status, 502);
});

test('FCR rejects invalid filters and makes missing migrations and malformed responses visible', async () => {
  for (const body of [
    { ...filtros, pagina: 0 }, { ...filtros, tamano_pagina: 201 },
    { ...filtros, filtro_recall: 'OTRO' }, { ...filtros, filtro_tab_nivel: 5 }
  ]) {
    calls = [];
    assert.equal((await post(body, '0', '', '/kpis/fcr/detalle')).status, 400);
    assert.equal(calls.length, 0);
  }
  calls = [];
  assert.equal((await post(filtros, '', '', '/kpis/fcr')).status, 401);
  assert.equal(calls.length, 0);
  result = { data: null, error: { code: 'PGRST202', message: 'Missing function' } };
  const missing = await post(filtros, '0', '', '/kpis/fcr');
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /Contactá al equipo de soporte/);
  result = { data: { servicio: 'OTRO', periodo: {}, general: { cantidadRegistros: 0,
    totalInteracciones: 0, totalRecallEfectivo: 0 }, por_lider: [] }, error: null };
  assert.equal((await post(filtros, '0', '', '/kpis/fcr')).status, 502);
});

test('a stalled KPI RPC is aborted with a visible 504 and the next request can succeed', async t => {
  const originalSetTimeout = global.setTimeout;
  let expirar;
  t.mock.method(global, 'setTimeout', (callback, ms, ...args) => {
    const timer = originalSetTimeout(callback, ms, ...args);
    if (ms === 30000) expirar = () => callback(...args);
    return timer;
  });
  let iniciar;
  const iniciada = new Promise(resolve => { iniciar = resolve; });
  let signalRpc;
  resolverRpc = signal => new Promise(resolve => {
    signalRpc = signal;
    signal.addEventListener('abort', () => resolve({ data: null, error: { message: 'AbortError' } }), { once: true });
    iniciar();
  });
  let respondio = false;
  const peticion = post(filtros, '0', '', '/kpis/fcr/detalle').then(response => {
    respondio = true;
    return response;
  });
  await iniciada;
  assert.equal(respondio, false);
  assert.equal(signalRpc.aborted, false);
  expirar();
  const response = await peticion;
  assert.equal(response.status, 504);
  assert.match((await response.json()).error, /30 segundos/);
  assert.equal(signalRpc.aborted, true);
  const data = { servicio: 'SOPORTE', periodo: { desde: '2026-09-01', hasta: '2026-09-30' },
    total: 0, pagina: 1, registros: [] };
  resolverRpc = async () => ({ data, error: null });
  const reintento = await post({ ...filtros, servicio: 'SOPORTE' }, '0', '', '/kpis/fcr/detalle');
  assert.equal(reintento.status, 200);
  assert.deepEqual(await reintento.json(), data);
});

test('disconnecting a KPI client aborts the outstanding Supabase request', async () => {
  let iniciar;
  const iniciada = new Promise(resolve => { iniciar = resolve; });
  let terminar;
  const cancelada = new Promise(resolve => { terminar = resolve; });
  let signalRpc;
  resolverRpc = signal => new Promise(resolve => {
    signalRpc = signal;
    signal.addEventListener('abort', () => {
      resolve({ data: null, error: { message: 'AbortError' } });
      terminar();
    }, { once: true });
    iniciar();
  });
  const controlador = new AbortController();
  const peticion = post(filtros, '0', '', '/kpis/fcr/tabulaciones', controlador.signal);
  const rechazada = assert.rejects(peticion, { name: 'AbortError' });
  await iniciada;
  controlador.abort();
  await rechazada;
  await cancelada;
  assert.equal(signalRpc.aborted, true);
});

test('context suggests JWT services and leader without locking filters while roles are pending', async () => {
  const response = await fetch(`${base}/kpis/contexto`, {
    headers: { 'x-test-range': '0', 'x-test-no-kpi-tool': 'true' }
  });
  assert.equal(response.status, 403);

  const allowed = await fetch(`${base}/kpis/contexto`, { headers: { 'x-test-range': '6' } });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), {
    servicios: ['SOPORTE-RRSS', 'ONBOARDING'], lider: 'LIDER A', restringido: false
  });
});

test('context suggests JWT services and leader when tool 6 is assigned', async () => {
  const response = await fetch(`${base}/kpis/contexto`, { headers: { 'x-test-range': '0' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    servicios: ['SOPORTE-RRSS', 'ONBOARDING'], lider: 'LIDER A', restringido: false
  });
});

test('any service and leader typed for testing reach the RPC with all seven parameters', async () => {
  result = { data: payload('SOPORTE', 'LIDER B'), error: null };
  const response = await post({ ...filtros, servicio: 'SOPORTE', filtro_lider: 'LIDER B' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(calls.at(-1), { name: 'consultar_cxh', params: {
    servicio: 'SOPORTE', fecha_desde: '2026-09-01', fecha_hasta: null,
    filtro_lider: 'LIDER B', filtro_canal: null, filtro_empleado_id: null, filtro_legajo: null
  } });
});

test('TMO sends the telephony RPC filters and validates its response shape', async () => {
  result = { data: tmoPayload(), error: null };
  const response = await post({ servicio: ' soporte ', fecha_desde: '2026-09-01',
    fecha_hasta: '2026-09-30', filtro_legajo: ' U570415 ', filtro_lider: ' LIDER A ' },
  '0', '', '/kpis/tmo');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), tmoPayload());
  assert.deepEqual(calls.at(-1), { name: 'consultar_tmo', params: {
    filtro_servicio: 'SOPORTE', fecha_desde: '2026-09-01', fecha_hasta: '2026-09-30',
    filtro_empleado_id: null, filtro_legajo: 'U570415', filtro_lider: 'LIDER A'
  } });

  result = { data: tmoPayload('VENTAS'), error: null };
  assert.equal((await post({ servicio: 'VENTAS', fecha_desde: '2026-09-01',
    fecha_hasta: '2026-09-30', filtro_empleado_id: 42 }, '0', '', '/kpis/tmo')).status, 200);
  assert.equal(calls.at(-1).params.filtro_empleado_id, 42);
  assert.equal(calls.at(-1).params.filtro_legajo, null);
});

test('TMO rejects invalid filters, reports missing RPC and rejects malformed data', async () => {
  for (const cambios of [
    { servicio: 'SOPORTE-RRSS' }, { fecha_desde: '2026-02-30' },
    { fecha_hasta: '2026-08-31' }, { filtro_empleado_id: 0 },
    { filtro_empleado_id: 42, filtro_legajo: 'U42' }, { filtro_lider: ['LIDER A'] }
  ]) {
    calls = [];
    assert.equal((await post({ servicio: 'SOPORTE', fecha_desde: '2026-09-01',
      fecha_hasta: '2026-09-30', ...cambios }, '0', '', '/kpis/tmo')).status, 400);
    assert.equal(calls.length, 0);
  }
  assert.equal((await post({ servicio: 'SOPORTE', fecha_desde: '2026-09-01',
    fecha_hasta: '2026-09-30' }, '', '', '/kpis/tmo')).status, 401);
  result = { data: null, error: { code: 'PGRST202', message: 'Missing function' } };
  assert.equal((await post({ servicio: 'SOPORTE', fecha_desde: '2026-09-01',
    fecha_hasta: '2026-09-30' }, '0', '', '/kpis/tmo')).status, 503);
  result = { data: { ...tmoPayload(), general: {} }, error: null };
  assert.equal((await post({ servicio: 'SOPORTE', fecha_desde: '2026-09-01',
    fecha_hasta: '2026-09-30' }, '0', '', '/kpis/tmo')).status, 502);
});

test('non-agents can filter their assigned service, dates, channel and employee', async () => {
  result = { data: { ...payload('ONBOARDING', 'LIDER B'), fuente: 'diaria' }, error: null };
  assert.equal((await post({ servicio: 'ONBOARDING', fecha_desde: '2026-09-01',
    fecha_hasta: '2026-09-03', filtro_canal: 'DIGITAL', filtro_empleado_id: 42,
    filtro_lider: 'LIDER B' }, '2')).status, 200);
  assert.deepEqual(calls.at(-1).params, {
    servicio: 'ONBOARDING', fecha_desde: '2026-09-01', fecha_hasta: '2026-09-03',
    filtro_canal: 'DIGITAL', filtro_empleado_id: 42, filtro_legajo: null, filtro_lider: 'LIDER B'
  });
  result = { data: payload(), error: null };
  assert.equal((await post(filtros, '2')).status, 200);
  assert.equal(calls.at(-1).params.filtro_lider, null);
});

test('missing sessions and ranks without metrics access cannot call RPC', async () => {
  for (const [body, rango, lider, status] of [
    [filtros, '', '', 401], [filtros, 'invalid', '', 403], [filtros, '7', '', 403]
  ]) {
    calls = [];
    assert.equal((await post(body, rango, lider)).status, status);
    assert.equal(calls.length, 0);
  }
});

test('invalid dates, duplicate identity filters and malformed values are rejected before RPC', async () => {
  for (const cambios of [
    { fecha_desde: '2026-02-30' }, { fecha_hasta: '2026-08-31' },
    { filtro_empleado_id: 42, filtro_legajo: 'U42' }, { filtro_empleado_id: 2147483648 },
    { filtro_canal: ['DIGITAL'] }, { servicio: ['ONBOARDING'] }, { rpc: 'otra_funcion' }
  ]) {
    calls = [];
    assert.equal((await post({ ...filtros, ...cambios }, '2')).status, 400);
    assert.equal(calls.length, 0);
  }
});

test('Supabase business errors are visible, failures are not empty successful datasets', async () => {
  result = { data: null, error: { code: 'P0001', message: 'No existe configuracion del servicio.' } };
  const response = await post();
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, result.error.message);
  result = { data: null, error: { code: 'PGRST202', message: 'Missing function' } };
  assert.equal((await post()).status, 500);
  for (const data of [null, [], { ...payload(), servicio: 'OTRO' }]) {
    result = { data, error: null };
    assert.equal((await post()).status, 502);
  }
});
