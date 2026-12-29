// Rutas para métricas y productividad
const express = require('express');
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const { ProductividadCache } = require('../utils/productividad-cache');
const productividadCache = new ProductividadCache();
const router = express.Router();
const { supabase, SUPABASE_URL, SUPABASE_KEY } = require('../config/database');
const { registerMetricas } = require('../services/metricas.service');
const { PERMISOS_VISTAS, ACCESOS_EXTRA } = require('../constants/permissions');
const { canAccessKpis } = require('../utils/kpi-access');
const { notifyFeedback } = require('../services/feedback-notification.service');

// Temporal: cualquier perfil con acceso a metricas puede consultar cualquier servicio/lider
// para validar la RPC. El control por roles se agregara mas adelante.
function contextoKpi(usuario) {
  if (!usuario) return null;
  const rango = typeof usuario.rango === 'number' || typeof usuario.rango === 'string'
    ? Number(String(usuario.rango).trim() || NaN) : NaN;
  const segmentos = Array.isArray(usuario.segmento) ? usuario.segmento : [usuario.segmento];
  const servicios = [...new Set(segmentos.filter(s => typeof s === 'string' && s.trim())
    .map(s => s.trim()))];
  const lider = typeof usuario.lider === 'string' ? usuario.lider.trim() : '';
  if (!PERMISOS_VISTAS.metricas.includes(rango) || !canAccessKpis(usuario)) return null;
  return { servicios, lider: lider || null, restringido: false };
}

router.get('/kpis/contexto', (req, res) => {
  const contexto = contextoKpi(req.user);
  if (!contexto) {
    return res.status(req.user ? 403 : 401).json({ error: 'La sesion no permite consultar KPIs.' });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json(contexto);
});

router.get('/kpis/alcances', async (req, res) => {
  if (!contextoKpi(req.user)) {
    return res.status(req.user ? 403 : 401).json({ error: 'La sesion no permite consultar KPIs.' });
  }
  const controlador = new AbortController();
  const limite = setTimeout(() => {
    controlador.abort();
    if (!res.destroyed) res.status(504).json({ error: 'La consulta de alcances demoró demasiado. Reintentá.' });
  }, 30000);
  const cancelar = () => { if (!res.writableEnded) controlador.abort(); };
  res.once('close', cancelar);
  try {
    const { data, error } = await supabase.rpc('consultar_kpis_alcances').abortSignal(controlador.signal);
    if (controlador.signal.aborted) return;
    if (error) {
      console.error('Error en consultar_kpis_alcances:', error);
      return res.status(error.code === '57014' ? 504 : 500).json({ error: 'No se pudieron consultar los alcances de KPIs.' });
    }
    if (!Array.isArray(data) || data.some(item => !item || typeof item !== 'object' || Array.isArray(item)
      || (item.subarea != null && typeof item.subarea !== 'string')
      || (item.servicio != null && typeof item.servicio !== 'string'))) {
      console.error('Respuesta invalida de consultar_kpis_alcances.');
      return res.status(502).json({ error: 'Los alcances de KPIs devolvieron un formato inesperado.' });
    }
    const pares = new Map();
    let incompletos = 0;
    for (const item of data) {
      const subarea = item.subarea?.trim(), servicio = item.servicio?.trim();
      if (!subarea || !servicio) { incompletos++; continue; }
      const clave = JSON.stringify([subarea.toUpperCase(), servicio.toUpperCase()]);
      if (!pares.has(clave)) pares.set(clave, { subarea, servicio });
    }
    if (incompletos) console.warn(`Alcances de KPIs: ${incompletos} registros sin subarea o servicio.`);
    const resultado = [...pares.values()].sort((a, b) =>
      a.subarea.localeCompare(b.subarea) || a.servicio.localeCompare(b.servicio));
    res.setHeader('Cache-Control', 'no-store');
    return res.json(resultado);
  } catch (error) {
    if (controlador.signal.aborted) return;
    console.error('Error inesperado al consultar alcances de KPIs:', error);
    return res.status(500).json({ error: 'No se pudieron consultar los alcances de KPIs.' });
  } finally {
    clearTimeout(limite);
    res.removeListener('close', cancelar);
  }
});

const textoKpi = valor => typeof valor === 'string' && valor.length <= 250;
const enteroEntre = (min, max) => valor => Number.isInteger(valor) && valor >= min && valor <= max;
const camposMultiplesKpi = [
  'filtro_servicios', 'filtro_subareas', 'filtro_canalidades', 'filtro_lideres', 'filtro_jefes', 'filtro_agentes'
];

function filtrosMultiplesValidos(filtros, contexto) {
  const listas = camposMultiplesKpi.slice(0, -1);
  if (listas.some(campo => filtros[campo] != null && (!Array.isArray(filtros[campo])
    || filtros[campo].some(valor => !textoKpi(valor) || !valor.trim())))) return false;
  const agentes = filtros.filtro_agentes;
  if (agentes != null && (!Array.isArray(agentes) || agentes.some(agente => {
    if (!agente || typeof agente !== 'object' || Array.isArray(agente)
      || Object.keys(agente).some(campo => !['tipo', 'valor', 'lider', 'jefe'].includes(campo))
      || !['id', 'legajo', 'nombre'].includes(agente.tipo)
      || !textoKpi(agente.valor) || !agente.valor.trim()
      || !textoKpi(agente.lider) || !agente.lider.trim()
      || (agente.jefe != null && !textoKpi(agente.jefe))
      || (agente.tipo === 'nombre' && !agente.jefe?.trim())) return true;
    return agente.tipo === 'id' && (!/^[1-9]\d*$/.test(agente.valor)
      || Number(agente.valor) > 2147483647);
  }))) return false;
  if (['servicio', 'filtro_subarea', 'filtro_canalidad', 'filtro_lider', 'filtro_jefe',
    'filtro_agente', 'filtro_legajo'].some(campo => typeof filtros[campo] === 'string' && filtros[campo].trim())
    || filtros.filtro_empleado_id != null) return false;
  if (contexto.restringido) {
    const lider = contexto.lider?.trim().toUpperCase();
    if (!lider || (filtros.filtro_lideres || []).some(valor => valor.trim().toUpperCase() !== lider)
      || (agentes || []).some(agente => agente.lider.trim().toUpperCase() !== lider)) return false;
  }
  return true;
}

function parametrosMultiplesKpi(filtros, contexto) {
  const parametros = {};
  for (const campo of camposMultiplesKpi.slice(0, -1)) {
    parametros[campo] = (filtros[campo] || []).map(valor => valor.trim());
  }
  if (contexto.restringido) parametros.filtro_lideres = [contexto.lider.trim()];
  parametros.filtro_agentes = (filtros.filtro_agentes || []).map(agente => ({
    tipo: agente.tipo, valor: agente.valor.trim(), lider: agente.lider.trim(),
    ...(agente.jefe != null ? { jefe: agente.jefe.trim() } : {})
  }));
  return parametros;
}

function enviarJsonKpi(req, res, json) {
  res.vary('X-KPI-Formato');
  if (req.get('X-KPI-Formato') === 'base64-json-v1') {
    return res.json({ formato: 'base64-json-v1', datos: Buffer.from(json, 'utf8').toString('base64') });
  }
  return res.type('json').send(json);
}

// extras: filtros propios de cada RPC ({ campo: validador }).
function registrarConsultaKpi(ruta, rpc, nombre, validarRespuesta, extras = {}, nombreServicio = 'servicio') {
  const esNps = rpc.startsWith('consultar_nps');
  const esFcr = rpc.startsWith('consultar_fcr_');
  const esProductividadUnificada = rpc === 'consultar_productividad';
  const esAc = rpc === 'consultar_ac';
  const esBajas = rpc === 'consultar_bajas';
  const esRetransfer = rpc === 'consultar_retransfer';
  const esRel = rpc === 'consultar_rel';
  const admiteOrganizacion = esNps || esFcr || esProductividadUnificada || esAc || esBajas || esRetransfer || esRel;
  router.post(ruta, async (req, res) => {
    const contexto = contextoKpi(req.user);
    if (!contexto) {
      return res.status(req.user ? 403 : 401).json({ error: 'La sesion no permite consultar KPIs.' });
    }
    const filtros = req.body;
    const multiple = admiteOrganizacion && filtros && typeof filtros === 'object'
      && camposMultiplesKpi.some(campo => Object.hasOwn(filtros, campo));
    const campos = ['servicio', 'fecha_desde', 'fecha_hasta', 'filtro_canal',
      'filtro_empleado_id', 'filtro_legajo', 'filtro_lider', ...Object.keys(extras),
      ...(admiteOrganizacion ? camposMultiplesKpi : [])];
    const fechaValida = valor => typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor)
      && !Number.isNaN(Date.parse(valor)) && new Date(valor).toISOString().slice(0, 10) === valor;
    if (!filtros || typeof filtros !== 'object' || Array.isArray(filtros)
      || Object.keys(filtros).some(campo => !campos.includes(campo))
      || (filtros.servicio != null && typeof filtros.servicio !== 'string')
      || (!admiteOrganizacion && (typeof filtros.servicio !== 'string' || !filtros.servicio.trim()))
      || !fechaValida(filtros.fecha_desde)
      || (filtros.fecha_hasta != null && (!fechaValida(filtros.fecha_hasta)
        || filtros.fecha_hasta < filtros.fecha_desde))
      || ['filtro_canal', 'filtro_legajo', 'filtro_lider'].some(campo =>
        filtros[campo] != null && (typeof filtros[campo] !== 'string' || filtros[campo].length > 250))
      || (filtros.filtro_empleado_id != null && (!Number.isInteger(filtros.filtro_empleado_id)
        || filtros.filtro_empleado_id < 1 || filtros.filtro_empleado_id > 2147483647))
      || (!esBajas && filtros.filtro_empleado_id != null && filtros.filtro_legajo?.trim())
      || (esBajas && filtros.filtro_canal?.trim()
        && !['DIGITAL', 'TELEFONICO'].includes(filtros.filtro_canal.trim().toUpperCase()))
      || (multiple && !filtrosMultiplesValidos(filtros, contexto))
      || Object.entries(extras).some(([campo, valido]) => filtros[campo] != null && !valido(filtros[campo]))) {
      return res.status(400).json({ error: `Los filtros de ${nombre} no son validos.` });
    }
    if (admiteOrganizacion && !esAc && !esBajas && !esRetransfer && !esRel && filtros.filtro_empleado_id == null && filtros.filtro_lider_sin_asignar !== true
      && !['servicio', 'filtro_area', 'filtro_subarea', 'filtro_canalidad', 'filtro_jefe',
        'filtro_lider', 'filtro_legajo', 'filtro_agente', 'filtro_canal']
        .some(campo => typeof filtros[campo] === 'string' && filtros[campo].trim())
      && !(multiple && (contexto.restringido || camposMultiplesKpi.some(campo => filtros[campo]?.length)))) {
      return res.status(400).json({ error: `Indica al menos un filtro para consultar ${esNps ? 'NPS' : esFcr ? 'FCR' : 'productividad'}.` });
    }
    const multiples = multiple ? parametrosMultiplesKpi(filtros, contexto) : null;
    const servicio = multiples
      ? (multiples.filtro_servicios.length === 1 ? multiples.filtro_servicios[0] : '')
      : filtros.servicio?.trim() || '';
    let parametros = {
      [nombreServicio]: admiteOrganizacion ? servicio || null : servicio,
      fecha_desde: filtros.fecha_desde,
      fecha_hasta: filtros.fecha_hasta ?? null,
      filtro_canal: filtros.filtro_canal?.trim() || null,
      filtro_empleado_id: filtros.filtro_empleado_id ?? null,
      filtro_legajo: filtros.filtro_legajo?.trim() || null,
      filtro_lider: filtros.filtro_lider?.trim() || null
    };
    for (const campo of Object.keys(extras)) {
      const valor = typeof filtros[campo] === 'string' ? filtros[campo].trim() || null : filtros[campo];
      if (valor != null || esProductividadUnificada || esAc || esBajas || esRetransfer || esRel) parametros[campo] = valor ?? null;
    }
    if (multiples) {
      if (esNps || esFcr) {
        delete parametros[nombreServicio];
        delete parametros.filtro_empleado_id;
        delete parametros.filtro_legajo;
        delete parametros.filtro_lider;
        delete parametros.filtro_subarea;
        delete parametros.filtro_canalidad;
        delete parametros.filtro_jefe;
        delete parametros.filtro_agente;
      } else {
        parametros[nombreServicio] = null;
      }
      parametros = { ...parametros, ...multiples };
    }
    const rpcConsulta = multiple ? `${rpc}_multiple` : rpc;
    let claveCache;
    let entradaCache;
    if (esProductividadUnificada) {
      const inicioCache = performance.now();
      claveCache = createHash('sha256')
        .update(JSON.stringify(req.user)).update('\0')
        .update(JSON.stringify(parametros)).digest('hex');
      const forzarConsulta = /(?:^|,)\s*(?:no-cache|no-store|max-age=0)(?:\s|,|$)/i
        .test(req.get('Cache-Control') || '');
      const json = forzarConsulta ? null : productividadCache.consultar(claveCache);
      if (json) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-KPI-Cache', 'HIT');
        res.setHeader('Server-Timing', `cache;dur=${(performance.now() - inicioCache).toFixed(1)}`);
        return enviarJsonKpi(req, res, json);
      }
      entradaCache = productividadCache.iniciar(claveCache);
      res.setHeader('X-KPI-Cache', 'MISS');
    }
    const controlador = new AbortController();
    const limite = setTimeout(() => {
      console.error(`Tiempo de espera agotado en ${rpcConsulta} (30 segundos).`);
      controlador.abort();
      if (!res.destroyed) {
        res.status(504).json({ error: `La consulta de ${nombre} demoró más de 30 segundos. Reintentá; si se repite, contactá al equipo de soporte.` });
      }
    }, 30000);
    const cancelar = () => {
      if (!res.writableEnded) {
        clearTimeout(limite);
        controlador.abort();
      }
    };
    res.once('close', cancelar);
    try {
      const inicioRpc = performance.now();
      const { data: respuesta, error } = await supabase.rpc(rpcConsulta, parametros).abortSignal(controlador.signal);
      const finRpc = performance.now();
      if (controlador.signal.aborted) return;
      const tiempoRpc = `supabase;dur=${(finRpc - inicioRpc).toFixed(1)}`;
      res.setHeader('Server-Timing', tiempoRpc);
      if (error) {
        console.error(`Error en ${rpcConsulta}:`, error);
        if (error.code === '57014') {
          return res.status(504).json({
            error: `La consulta de ${nombre} superó el tiempo de espera de la base de datos. Probá con un rango menor o filtros más específicos.`
          });
        }
        if (error.code === 'PGRST202' && (multiple || esFcr)) {
          return res.status(503).json({ error: `Faltan las funciones necesarias para consultar ${nombre}. Contactá al equipo de soporte.` });
        }
        return res.status(error.code === 'P0001' ? 400 : 500).json({
          error: error.code === 'P0001' ? error.message : `No se pudo consultar ${nombre}.`
        });
      }
      const data = rpc === 'consultar_nps' ? normalizarRespuestaNps(respuesta, servicio) : respuesta;
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || !data.periodo || !validarRespuesta(data, servicio)) {
        console.error(`Respuesta invalida de ${rpcConsulta}.`);
        return res.status(502).json({ error: `${nombre} devolvio un formato inesperado.` });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Server-Timing',
        `${tiempoRpc}, preparacion;dur=${(performance.now() - finRpc).toFixed(1)}`);
      if (esProductividadUnificada) {
        const json = JSON.stringify({ ...data, servicio: servicio.toUpperCase() });
        productividadCache.guardar(claveCache, entradaCache, json);
        return enviarJsonKpi(req, res, json);
      }
      return enviarJsonKpi(req, res, JSON.stringify(admiteOrganizacion ? { ...data, servicio: servicio.toUpperCase() } : data));
    } catch (error) {
      if (controlador.signal.aborted) return;
      console.error(`Error inesperado al consultar ${nombre}:`, error);
      return res.status(500).json({ error: `No se pudo consultar ${nombre}.` });
    } finally {
      if (esProductividadUnificada) productividadCache.descartar(claveCache, entradaCache);
      clearTimeout(limite);
      res.removeListener('close', cancelar);
    }
  });
}

const respuestaPorLider = data => !!data.general && Array.isArray(data.por_lider);
const serviciosTmo = new Set(['SOPORTE', 'VENTAS', 'ONBOARDING', 'RETENCION', 'DEGRA']);
const camposTmo = ['cantidad_registros', 'atendidas', 'salientes', 'acd_segundos',
  'hold_segundos', 'acw_segundos', 'tiempo_total_segundos', 'tmo_segundos', 'tmo_minutos'];
const esObjeto = valor => !!valor && typeof valor === 'object' && !Array.isArray(valor);
const numeroFinito = valor => typeof valor === 'number' && Number.isFinite(valor);
function normalizarRespuestaNps(data, servicio) {
  if (!esObjeto(data) || !Array.isArray(data.subareas)) return data;
  const servicios = [];
  for (const subarea of data.subareas) {
    if (!esObjeto(subarea) || !Array.isArray(subarea.canalidades)) return null;
    for (const canalidad of subarea.canalidades) {
      if (!esObjeto(canalidad) || !Array.isArray(canalidad.servicios)) return null;
      for (const entrada of canalidad.servicios) {
        if (!esObjeto(entrada) || typeof entrada.servicio !== 'string') return null;
        if (!servicio || entrada.servicio.trim().toUpperCase() === servicio.toUpperCase()) {
          if (typeof subarea.subarea !== 'string' || typeof canalidad.canalidad !== 'string'
            || (entrada.area != null && typeof entrada.area !== 'string')) return null;
          servicios.push({ ...entrada, dimensiones: {
            area: entrada.area ?? null, subarea: subarea.subarea, canalidad: canalidad.canalidad
          } });
        }
      }
    }
  }
  if (!data.subareas.length && esObjeto(data.general)
    && ['cantidad_encuestas', 'cantidad_calificadas', 'promotores', 'neutros', 'detractores']
      .every(campo => data.general[campo] === 0)) {
    return { periodo: data.periodo, general: data.general, por_lider: [] };
  }
  if (!servicio) {
    if (!servicios.length || servicios.some(entrada => !respuestaPorLider(entrada))) return null;
    return { periodo: data.periodo, general: data.general, por_servicio: servicios };
  }
  if (servicios.length !== 1) return null;
  const seleccionado = servicios[0];
  return { periodo: data.periodo, general: seleccionado.general, por_lider: seleccionado.por_lider,
    dimensiones: seleccionado.dimensiones };
}
const agregadoTmoValido = valor => esObjeto(valor) && camposTmo.every(campo => numeroFinito(valor[campo]));
const agenteTmoValido = (agente, conDiarios = false) => esObjeto(agente)
  && agregadoTmoValido(agente)
  && (agente.empleado_id === null || (Number.isInteger(agente.empleado_id) && agente.empleado_id > 0))
  && (agente.legajo === null || typeof agente.legajo === 'string')
  && typeof agente.agente === 'string'
  && (!conDiarios || (typeof agente.jefe === 'string' && Array.isArray(agente.datos_diarios)
    && agente.datos_diarios.every(dia => esObjeto(dia) && typeof dia.fecha === 'string'
      && agregadoTmoValido(dia))));
const respuestaTmoValida = (data, servicio) => esObjeto(data)
  && data.fuente === 'metricas_telecom.tmo'
  && data.servicio === servicio
  && typeof data.fecha_desde === 'string' && typeof data.fecha_hasta === 'string'
  && agregadoTmoValido(data.general) && numeroFinito(data.general.talk_saliente_segundos)
  && Array.isArray(data.por_filtro_pliego) && data.por_filtro_pliego.every(agregadoTmoValido)
  && Array.isArray(data.por_agente) && data.por_agente.every(agente => agenteTmoValido(agente))
  && Array.isArray(data.por_lider) && data.por_lider.every(lider => esObjeto(lider)
    && typeof lider.lider === 'string' && Number.isInteger(lider.cantidad_agentes)
    && agregadoTmoValido(lider) && Array.isArray(lider.agentes)
    && lider.agentes.every(agente => agenteTmoValido(agente, true)));

router.post('/kpis/tmo', async (req, res) => {
  if (!contextoKpi(req.user)) {
    return res.status(req.user ? 403 : 401).json({ error: 'La sesion no permite consultar KPIs.' });
  }
  const filtros = req.body;
  const campos = ['servicio', 'fecha_desde', 'fecha_hasta', 'filtro_empleado_id', 'filtro_legajo', 'filtro_lider'];
  const fechaValida = valor => typeof valor === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(valor)
    && !Number.isNaN(Date.parse(valor)) && new Date(valor).toISOString().slice(0, 10) === valor;
  if (!esObjeto(filtros) || Object.keys(filtros).some(campo => !campos.includes(campo))
    || typeof filtros.servicio !== 'string' || !serviciosTmo.has(filtros.servicio.trim().toUpperCase())
    || !fechaValida(filtros.fecha_desde) || !fechaValida(filtros.fecha_hasta)
    || filtros.fecha_hasta < filtros.fecha_desde
    || ['filtro_legajo', 'filtro_lider'].some(campo =>
      filtros[campo] != null && (typeof filtros[campo] !== 'string' || filtros[campo].length > 250))
    || (filtros.filtro_empleado_id != null && (!Number.isInteger(filtros.filtro_empleado_id)
      || filtros.filtro_empleado_id < 1 || filtros.filtro_empleado_id > 2147483647))
    || (filtros.filtro_empleado_id != null && filtros.filtro_legajo?.trim())) {
    return res.status(400).json({ error: 'Los filtros de TMO no son validos.' });
  }

  const servicio = filtros.servicio.trim().toUpperCase();
  const parametros = {
    filtro_servicio: servicio,
    fecha_desde: filtros.fecha_desde,
    fecha_hasta: filtros.fecha_hasta,
    filtro_empleado_id: filtros.filtro_empleado_id ?? null,
    filtro_legajo: filtros.filtro_legajo?.trim() || null,
    filtro_lider: filtros.filtro_lider?.trim() || null
  };
  const controlador = new AbortController();
  const limite = setTimeout(() => {
    console.error('Tiempo de espera agotado en consultar_tmo (30 segundos).');
    controlador.abort();
    if (!res.destroyed) {
      res.status(504).json({ error: 'La consulta de TMO demoró más de 30 segundos. Reintentá; si se repite, contactá al equipo de soporte.' });
    }
  }, 30000);
  const cancelar = () => {
    if (!res.writableEnded) {
      clearTimeout(limite);
      controlador.abort();
    }
  };
  res.once('close', cancelar);
  try {
    const { data, error } = await supabase.rpc('consultar_tmo', parametros).abortSignal(controlador.signal);
    if (controlador.signal.aborted) return;
    if (error) {
      console.error('Error en consultar_tmo:', error);
      if (error.code === 'PGRST202') {
        return res.status(503).json({ error: 'Falta la función necesaria para consultar TMO. Contactá al equipo de soporte.' });
      }
      return res.status(error.code === 'P0001' ? 400 : 500).json({
        error: error.code === 'P0001' ? error.message : 'No se pudo consultar TMO.'
      });
    }
    if (!respuestaTmoValida(data, servicio) || data.fecha_desde !== filtros.fecha_desde
      || data.fecha_hasta !== filtros.fecha_hasta) {
      console.error('Respuesta invalida de consultar_tmo.');
      return res.status(502).json({ error: 'TMO devolvio un formato inesperado.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    return enviarJsonKpi(req, res, JSON.stringify(data));
  } catch (error) {
    if (controlador.signal.aborted) return;
    console.error('Error inesperado al consultar TMO:', error);
    return res.status(500).json({ error: 'No se pudo consultar TMO.' });
  } finally {
    clearTimeout(limite);
    res.removeListener('close', cancelar);
  }
});

registrarConsultaKpi('/kpis/productividad', 'consultar_cxh', 'productividad',
  (data, servicio) => respuestaPorLider(data) && ['diaria', 'mensual'].includes(data.fuente) && data.servicio === servicio);
const filtrosOrganizacion = {
  filtro_area: textoKpi, filtro_subarea: textoKpi, filtro_canalidad: textoKpi, filtro_jefe: textoKpi
};
registrarConsultaKpi('/kpis/ac', 'consultar_ac', 'AC',
  data => esObjeto(data.general) && Array.isArray(data.subareas),
  filtrosOrganizacion, 'filtro_servicio');
registrarConsultaKpi('/kpis/bajas', 'consultar_bajas', 'bajas',
  data => esObjeto(data.general) && Array.isArray(data.subareas),
  filtrosOrganizacion, 'filtro_servicio');
registrarConsultaKpi('/kpis/rel', 'consultar_rel', 'REL',
  data => esObjeto(data.general) && Array.isArray(data.subareas),
  filtrosOrganizacion, 'filtro_servicio');
registrarConsultaKpi('/kpis/retransferencia', 'consultar_retransfer', 'retransferencia',
  data => esObjeto(data.general) && Array.isArray(data.subareas),
  { filtro_subarea: textoKpi, filtro_canalidad: textoKpi, filtro_jefe: textoKpi }, 'filtro_servicio');
registrarConsultaKpi('/kpis/productividad/unificada', 'consultar_productividad', 'productividad',
  data => esObjeto(data.general) && Array.isArray(data.subareas), filtrosOrganizacion);
registrarConsultaKpi('/kpis/nps', 'consultar_nps', 'NPS',
  data => (respuestaPorLider(data) || (esObjeto(data.general) && Array.isArray(data.por_servicio)))
    && Number.isInteger(data.general.cantidad_encuestas)
    && Number.isInteger(data.general.cantidad_calificadas) && Number.isFinite(data.general.nps),
  filtrosOrganizacion);
registrarConsultaKpi('/kpis/nps/detalle', 'consultar_nps_detalle', 'las encuestas NPS',
  data => Number.isInteger(data.total) && Number.isInteger(data.pagina) && Array.isArray(data.encuestas), {
    ...filtrosOrganizacion,
    filtro_agente: textoKpi,
    filtro_tipo: valor => ['PROMOTOR', 'NEUTRO', 'DETRACTOR', 'SIN_CALIFICACION'].includes(valor),
    filtro_etiqueta_nivel: enteroEntre(1, 4),
    filtro_etiqueta: textoKpi,
    busqueda: textoKpi,
    pagina: enteroEntre(1, 100000),
    tamano_pagina: enteroEntre(1, 200)
  });
registrarConsultaKpi('/kpis/nps/textos', 'consultar_nps_textos', 'los comentarios NPS',
  data => Number.isInteger(data.sin_etiqueta) && Array.isArray(data.por_nota)
    && Array.isArray(data.por_etiqueta) && Array.isArray(data.palabras), {
    ...filtrosOrganizacion,
    filtro_agente: textoKpi,
    limite_palabras: enteroEntre(1, 200)
  });
const servicioFcrValido = (data, servicio) => data.servicio === servicio.toUpperCase()
  || (!servicio && data.servicio === null);
registrarConsultaKpi('/kpis/fcr', 'consultar_fcr_resumen', 'FCR',
  (data, servicio) => servicioFcrValido(data, servicio) && respuestaPorLider(data) && Number.isInteger(data.general.cantidadRegistros)
    && Number.isFinite(data.general.totalInteracciones) && Number.isFinite(data.general.totalRecallEfectivo),
  filtrosOrganizacion, 'filtro_servicio');
registrarConsultaKpi('/kpis/fcr/tabulaciones', 'consultar_fcr_tabulaciones', 'las tabulaciones FCR',
  (data, servicio) => servicioFcrValido(data, servicio) && Number.isInteger(data.total)
    && Number.isInteger(data.sin_etiqueta) && Number.isInteger(data.total_con_recall)
    && Number.isInteger(data.sin_etiqueta_con_recall) && Array.isArray(data.categorias), {
    ...filtrosOrganizacion,
    filtro_agente: textoKpi,
    filtro_lider_sin_asignar: valor => typeof valor === 'boolean',
    filtro_contacto: valor => ['PRIMERO', 'SEGUNDO'].includes(valor),
    nivel: enteroEntre(1, 4),
    limite: enteroEntre(1, 50)
  }, 'filtro_servicio');
registrarConsultaKpi('/kpis/fcr/detalle', 'consultar_fcr_detalle', 'el detalle FCR',
  (data, servicio) => servicioFcrValido(data, servicio) && Number.isInteger(data.total)
    && Number.isInteger(data.pagina) && Array.isArray(data.registros), {
    ...filtrosOrganizacion,
    filtro_agente: textoKpi,
    filtro_lider_sin_asignar: valor => typeof valor === 'boolean',
    filtro_recall: valor => ['CON_RECALL', 'SIN_RECALL'].includes(valor),
    filtro_tab_contacto: valor => ['PRIMERO', 'SEGUNDO'].includes(valor),
    filtro_tab_nivel: enteroEntre(1, 4),
    filtro_tab: textoKpi,
    busqueda: textoKpi,
    pagina: enteroEntre(1, 100000),
    tamano_pagina: enteroEntre(1, 200)
  }, 'filtro_servicio');

// Obtener métricas en formato CSV
router.get("/metricas", async (req, res) => {
  if (!contextoKpi(req.user)) {
    return res.status(req.user ? 403 : 401).json({ error: 'La sesion no permite consultar KPIs.' });
  }
  const { data, error } = await supabase.rpc('generar_csv_agentes');

  if (error) {
    console.error("Error al generar CSV:", error);
    return res.status(500).json({ error: error.message });
  }

  const csv = data;

  res.setHeader('Content-Disposition', 'attachment; filename="agentes.csv"');
  res.setHeader('Content-Type', 'text/csv');
  res.send(csv);
});

// Obtener fecha actual
router.get("/fechaActual", async (req, res) => {
  let { data, error } = await supabase
    .rpc('get_fecha_hoy');
  if (error) console.error(error);
  else res.json(data);
});

// Cargar productividad diaria
router.post("/produDiaria", async (req, res) => {
  try {
    if (!Array.isArray(req.body)) {
      throw new Error("El cuerpo de la solicitud debe ser un array");
    }

    const BATCH_SIZE = 500;
    const totalRecords = req.body.length;
    let processedRecords = 0;
    const results = [];
    const errors = [];

    // Procesar por lotes
    for (let i = 0; i < totalRecords; i += BATCH_SIZE) {
      const batch = req.body.slice(i, i + BATCH_SIZE);

      try {
        const { data, error } = await supabase
          .rpc('call_kpi_set_datos_produ_diaria', {
            json_input: batch
          });

        if (error) {
          console.error(`Error en lote ${i / BATCH_SIZE + 1}:`, {
            message: error.message,
            details: error.details,
            code: error.code,
            hint: error.hint || 'No hay sugerencia disponible'
          });
          errors.push({
            batch: i / BATCH_SIZE + 1,
            error: error.message,
            records: batch
          });
        } else {
          processedRecords += batch.length;
          results.push(...(data || []));
        }
      } catch (batchError) {
        console.error(`Error procesando lote ${i / BATCH_SIZE + 1}:`, batchError);
        errors.push({
          batch: i / BATCH_SIZE + 1,
          error: batchError.message,
          records: batch
        });
      }
    }

    // Respuesta final
    if (errors.length > 0) {
      return res.status(207).json({
        success: errors.length < Math.ceil(totalRecords / BATCH_SIZE),
        processed: processedRecords,
        total: totalRecords,
        batches: Math.ceil(totalRecords / BATCH_SIZE),
        errors: errors,
        results: results,
        message: `Procesado con algunos errores (${processedRecords}/${totalRecords} registros)`
      });
    }

    return res.json({
      success: true,
      processed: processedRecords,
      batches: Math.ceil(totalRecords / BATCH_SIZE),
      data: results,
      message: `Todos los datos procesados correctamente (${totalRecords} registros)`
    });

  } catch (error) {
    console.error("Error en el servidor:", {
      message: error.message,
      stack: error.stack
    });
    return res.status(500).json({
      error: "Error interno del servidor",
      message: error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
});

// Obtener productividad diaria
router.get("/TraerProdu", async (req, res) => {
  try {
    const mail_lider = req.query.email;
    const { data, error } = await supabase
      .rpc('call_kpi_get_productividad_diaria', { mail_lider: mail_lider });

    if (error) {
      console.error(error);
      return res.status(500).json({ error: "Error en Supabase" });
    }

    console.log("Datos desde Supabase:", data);
    res.status(200).json(data);

  } catch (err) {
    console.error("Error general:", err);
    res.status(500).json({ error: "Error interno del servidor" });
  }
});

// Obtener productividad diaria por agente
router.get("/produDiariaPorAgente", async (req, res) => {
  const agente = req.query.email;

  const { data, error } = await supabase
    .rpc('call_get_productividad_diaria_poragente', {
      mail_agente: agente
    });

  if (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }
  res.json(data);
});

// Obtener productividad diaria por equipo
router.get("/produDiariaPorEquipo", async (req, res) => {
  const mail_lider = req.query.email;

  const { data, error } = await supabase
    .rpc('call_kpi_get_productividad_diaria', {
      mail_lider
    });

  if (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }
  res.json(data);
});

// Setear último intervalo de carga
router.post("/produDiaria/setearUltimoIntervalo", async (req, res) => {
  const mail = req.query.mail;

  let { data, error } = await supabase
    .rpc('call_kpi_set_carga_productividad_diara', {
      mail
    });

  if (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }

  res.json(data);
});

// Obtener último intervalo de carga
router.get("/produDiaria/obtenerUltimoIntervalo", async (req, res) => {
  let { data, error } = await supabase
    .rpc('call_kpi_get_carga_productividad_diaria');

  if (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }

  res.json(data);
});

// Vaciar tabla de productividad diaria
router.post("/produDiaria/vaciarTabla", async (req, res) => {
  const usuario = req.user;
  const rango = usuario?.rango === null || usuario?.rango === undefined || String(usuario.rango).trim() === ''
    ? NaN
    : Number(usuario.rango);
  const tieneAccesoPorRango = PERMISOS_VISTAS.cargarprodudiaria.includes(rango);
  const tieneAccesoEspecial = ACCESOS_EXTRA.cargarprodudiaria.includes(usuario?.email);

  if (!tieneAccesoPorRango && !tieneAccesoEspecial) {
    return res.status(403).json({ error: "Acceso denegado: permiso insuficiente" });
  }

  let { data, error } = await supabase
    .rpc('call_kpi_delete_productividad_diaria');

  if (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }

  res.json(data);
});

// Setear feedback
router.post("/feedback", async (req, res) => {
  const feedback = req.body;

  let { data, error } = await supabase
    .rpc('set_feedback', {
      json_datos: feedback
    });

  if (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }
  notifyFeedback(feedback).catch(error => console.error('Error enviando notificación de feedback:', error));
  res.json(data);
});

// Obtener todos los feedbacks
router.get("/feedback/all", async (req, res) => {
  let { data, error } = await supabase
    .rpc('get_feedback');

  if (error) {
    console.error(error);
    return res.status(500).json({ error: error.message });
  }

  res.json(data);
});

// Obtener NPS por equipo
/*router.get("/nps", async (req, res) => {
  const email = req.query.email;

  if (!email) {
    return res.status(400).json({ error: "El parámetro 'email' es requerido." });
  }

  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_nps_encuestas?mail=${encodeURIComponent(email)}&fecha_inicio=2026-02-01&fecha_fin=2026-02-11`, {
      method: 'GET',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Accept-Profile': 'kpi'
      }
    });

    if (!response.ok) {
      const errorData = await response.json();
      console.error("Error en la consulta NPS:", errorData);
      return res.status(response.status).json({
        error: "Error al obtener datos de NPS",
        details: errorData.message || `HTTP error! status: ${response.status}`
      });
    }

    const data = await response.json();

    if (!data || data.length === 0) {
      console.log(`No se encontraron datos NPS para el líder: ${email}`);
      return res.status(404).json({
        message: "No se encontraron datos de NPS para este líder",
        data: []
      });
    }

    console.log(`Datos NPS obtenidos para ${email}:`, data.length, "registros");
    res.json(data);

  } catch (error) {
    console.error("Error al obtener NPS:", error);
    return res.status(500).json({
      error: "Error interno del servidor",
      message: error.message
    });
  }
});*/

router.get("/nps", async (req, res) => {

  const { email, fecha_inicio, fecha_fin } = req.query;

  if (!email) {
    return res.status(400).json({
      error: "El parámetro 'email' es requerido."
    });
  }

  try {

    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/rpc/get_nps_encuestas`,
      {
        method: 'POST',
        headers: {
          'apikey': SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type': 'application/json',
          'Accept-Profile': 'kpi',
          'Content-Profile': 'kpi'
        }
        ,
        body: JSON.stringify({
          mail: email,
          fecha_inicio,
          fecha_fin
        })
      }
    );

    const data = await response.json();

    if (!response.ok) {
      console.error("Error en la consulta NPS:", data);

      return res.status(response.status).json({
        error: "Error al obtener datos de NPS",
        details: data?.message || response.statusText
      });
    }

    if (!Array.isArray(data) || data.length === 0) {

      console.log(`No se encontraron datos NPS para: ${email}`);

      return res.status(404).json({
        message: "No se encontraron datos de NPS",
        data: []
      });
    }

    console.log(`Datos NPS obtenidos para ${email}:`, data.length, "registros");

    res.json(data);

  } catch (error) {

    console.error("Error al obtener NPS:", error);

    return res.status(500).json({
      error: "Error interno del servidor",
      message: error.message
    });
  }
});

// Obtener productividad completa
router.get("/produCompleta", async (req, res) => {
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_productividad_diaria_completa`, {
      method: 'GET',
      headers: {
        'apikey': SUPABASE_KEY,
        'Authorization': `Bearer ${SUPABASE_KEY}`,
        'Accept-Profile': 'kpi'
      }
    });

    if (!response.ok) {
      const errorData = await response.json();
      console.error("Error en la consulta NPS:", errorData);
      return res.status(response.status).json({
        error: "Error al obtener datos de NPS",
        details: errorData.message || `HTTP error! status: ${response.status}`
      });
    }

    const data = await response.json();

    if (!data || data.length === 0) {
      return res.json({
        message: "No se encontraron datos de NPS para este líder",
        data: []
      });
    }

    res.json(data);

  } catch (error) {
    console.error("Error al obtener NPS:", error);
    return res.status(500).json({
      error: "Error interno del servidor",
      message: error.message
    });
  }
});

// Registrar endpoints de subida (cargarFCR, cargarNPS, cargarREL)
registerMetricas(router);

// Debug: contar filas en kpi.datos_resolucion
router.get('/debug/datos_resolucion/count', async (req, res) => {
  try {
    const { data, count, error } = await supabase.from('kpi.datos_resolucion').select('*', { count: 'exact' });
    if (error) {
      console.error('Error contando datos_resolucion:', error);
      return res.status(500).json({ error });
    }
    return res.json({ count: count ?? (data ? data.length : 0) });
  } catch (err) {
    console.error('Error en /debug/datos_resolucion/count:', err);
    return res.status(500).json({ error: err.message });
  }
});

// Debug: obtener una muestra de filas de kpi.datos_resolucion
router.get('/debug/datos_resolucion/sample', async (req, res) => {
  try {
    const { data, error } = await supabase.from('kpi.datos_resolucion').select('*').limit(10);
    if (error) {
      console.error('Error obteniendo sample datos_resolucion:', error);
      return res.status(500).json({ error });
    }
    return res.json({ sample: data });
  } catch (err) {
    console.error('Error en /debug/datos_resolucion/sample:', err);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
