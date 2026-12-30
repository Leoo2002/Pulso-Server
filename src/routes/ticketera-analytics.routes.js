const express = require('express');
const { performance } = require('node:perf_hooks');
const { supabase } = require('../config/database');
const { canUseTicketing } = require('../utils/ticket-access');
const { requireTicketeraAccess, hasTicketeraAccess, normalizeTicketera } = require('../middlewares/ticketera-access');

const router = express.Router();
const arrays = ['lideres', 'canales', 'tipos', 'estados'];
const scalar = ['desde', 'hasta', 'granularidad', 'zona_horaria'];
const detailScalar = ['dimension', 'valor', 'motivo', 'pagina', 'tamano'];

function parseFilters(body, detail) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('Los filtros deben ser un objeto.');
  }
  const allowed = new Set(['servicio', ...arrays, ...scalar, ...(detail ? detailScalar : [])]);
  const params = {};
  for (const [key, value] of Object.entries(body)) {
    if (!allowed.has(key)) throw new Error(`Filtro no admitido: ${key}.`);
    if (key === 'servicio') continue;
    if (value === null || value === '') continue;
    if (arrays.includes(key)) {
      if (!Array.isArray(value) || value.length > 200
        || value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 250)) {
        throw new Error(`El filtro ${key} debe contener una lista de valores válidos.`);
      }
    } else if (key === 'pagina' || key === 'tamano') {
      if (!Number.isSafeInteger(value) || value < 1 || (key === 'tamano' && value > 100)) {
        throw new Error('La página o el tamaño no son válidos.');
      }
    } else if (typeof value !== 'string' || value.length > 250) {
      throw new Error(`El filtro ${key} no es válido.`);
    }
    params[`p_${key}`] = value;
  }
  return params;
}

function handler(mode = 'summary') {
  const detail = mode === 'detail';
  const exporting = mode === 'export';
  const teams = mode === 'teams';
  return async (req, res) => {
    const range = Number(req.user?.rango);
    if (!canUseTicketing(req.user) || !Number.isInteger(range) || range === 0) {
      return res.status(403).json({ error: 'No tienes permisos para consultar las métricas.' });
    }
    let params;
    try {
      params = parseFilters(req.body, detail);
      const requested = req.body.servicio === undefined ? 'ONBOARDING' : req.body.servicio;
      if (typeof requested !== 'string') throw new Error('El servicio no es válido.');
      const alias = requested.trim().toUpperCase();
      params.p_servicio = normalizeTicketera(alias === 'ONBO' ? 'ONBOARDING' : alias === 'ABONO' ? 'DEGRA' : alias);
      if (!['ONBOARDING', 'VENTAS', 'DEGRA'].includes(params.p_servicio)) {
        throw new Error('Servicio no válido. Use VENTAS, ONBOARDING o DEGRA.');
      }
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    if (!hasTicketeraAccess(req, params.p_servicio)) {
      return res.status(403).json({ error: 'No tienes permisos para acceder a esta ticketera.' });
    }
    if (detail || teams) delete params.p_granularidad;
    const rpc = { summary: 'obtener_analitica_ticketera_multi', detail: 'obtener_detalle_analitica_ticketera_multi',
      export: 'exportar_analitica_ticketera_multi', teams: 'obtener_equipos_agentes_ticketera_multi' }[mode];
    const started = performance.now();
    const timeoutResponse = () => res.status(504).json({
      error: 'La consulta demoró demasiado. Reducí el rango de fechas o reintentá.',
      code: 'ANALYTICS_TIMEOUT'
    });
    const reportFailure = (error, etapa = 'rpc') => {
      const duration = Math.round(performance.now() - started);
      const timeout = error?.code === '57014';
      res.locals.securityErrorType = timeout ? 'database_timeout'
        : ['22023', '22007'].includes(error?.code) ? 'validation_error' : 'analytics_error';
      res.locals.securityContext = {
        ...res.locals.securityContext,
        servicio: params.p_servicio,
        consulta: {
          funcion: rpc, etapa, codigo: typeof error?.code === 'string' ? error.code : 'UNKNOWN',
          duracion_ms: duration, desde: params.p_desde || null, hasta: params.p_hasta || null,
          granularidad: params.p_granularidad || null,
          filtros_seleccionados: Object.fromEntries(arrays.map(key => [key, params[`p_${key}`]?.length || 0]))
        }
      };
      console.error(`Error en ${rpc}:`, { servicio: params.p_servicio, duracion_ms: duration, error });
      return timeout;
    };
    try {
      const { data, error } = await supabase.rpc(rpc, params);
      if (error) {
        if (reportFailure(error)) return timeoutResponse();
        return res.status(error.code === '22023' || error.code === '22007' ? 400 : 500)
          .json({ error: error.code === '22023' ? error.message : 'No se pudo consultar la analítica de Ticketera.' });
      }
      const validAnalytics = (value) => value && typeof value === 'object'
        && value.kpis && value.distribuciones && Array.isArray(value.volumen);
      const validTeams = (value) => value.total && typeof value.total === 'object'
        && Array.isArray(value.equipos) && Array.isArray(value.agentes)
        && value.equipos.every((team) => team && typeof team === 'object' && Array.isArray(team.agentes));
      const validExport = () => validAnalytics(data.analitica)
        && Array.isArray(data.columnas) && data.columnas.length > 0
        && data.columnas.every((column) => typeof column === 'string' && column.length > 0)
        && new Set(data.columnas).size === data.columnas.length
        && Array.isArray(data.items) && data.total === data.items.length
        && data.items.every((item) => item && typeof item === 'object' && !Array.isArray(item)
          && Object.keys(item).every((key) => data.columnas.includes(key)));
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || (exporting ? !validExport() : detail ? !Array.isArray(data.items)
          : teams ? !validTeams(data) : !validAnalytics(data))) {
        reportFailure({ code: 'INVALID_ANALYTICS_RESPONSE', message: 'Respuesta de analítica con formato inesperado.' });
        return res.status(502).json({ error: 'La analítica devolvió un formato inesperado.' });
      }
      if (mode === 'summary' && data.calidad_datos?.sin_fecha_carga > 0) {
        const serviceId = { VENTAS: 2, ONBOARDING: 3, DEGRA: 4 }[params.p_servicio];
        let query = supabase.schema('tickets_soporte').from('ticketera_analitica_multi')
          .select('caso_id,id_tck,estado').eq('tipo_ticketera', serviceId).is('fecha_carga', null);
        for (const [filter, column] of [['lideres', 'lider'], ['canales', 'canal'], ['tipos', 'tipo']]) {
          if (params[`p_${filter}`]?.length) query = query.in(column, params[`p_${filter}`]);
        }
        const { data: cases, error: casesError } = await query;
        if (casesError || !Array.isArray(cases)) {
          if (reportFailure(casesError || { code: 'INVALID_MISSING_DATES_RESPONSE',
            message: 'Respuesta de casos sin fecha con formato inesperado.' }, 'diagnostico_fechas')) return timeoutResponse();
          return res.status(500).json({ error: 'No se pudieron identificar los casos sin fecha de creación.' });
        }
        data.calidad_datos.casos_sin_fecha = cases.map((item) => ({
          caso_id: item.caso_id,
          id_tck: item.id_tck,
          excluido_por_fechas: Boolean(params.p_desde || params.p_hasta)
            && (!params.p_estados?.length || params.p_estados.includes(item.estado))
        }));
      }
      return res.json(data);
    } catch (error) {
      if (reportFailure(error)) return timeoutResponse();
      return res.status(500).json({ error: 'No se pudo consultar la analítica de Ticketera.' });
    }
  };
}

router.post('/tickets/analytics', requireTicketeraAccess(), handler());
router.post('/tickets/analytics/detail', requireTicketeraAccess(), handler('detail'));
router.post('/tickets/analytics/export', requireTicketeraAccess(), handler('export'));
router.post('/tickets/analytics/teams', requireTicketeraAccess(), handler('teams'));

module.exports = router;
