const express = require('express');
const multer = require('multer');
const { randomUUID } = require('crypto');
const { supabase, SUPABASE_URL } = require('../config/database');
const { ticketPermissions } = require('../utils/ticket-access');
const { loadTicketeraAccess } = require('../middlewares/ticketera-access');
const { optimizeImage, ImageValidationError } = require('../utils/optimize-image');
const { recordRejectedFile, recordUploadError } = require('../utils/upload-security-context');
const { streamStorageObject } = require('../utils/stream-storage-object');
const { imageUploadQueue, withImageUpload, imageRequestContext } = require('../middlewares/image-upload-queue');

const router = express.Router();
const IMAGE_BUCKET = 'ticketera-imagenes';
const IMAGE_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp'
};
const SERVICES = {
  VENTAS: 'TICKETERA_VENTAS',
  ONBOARDING: 'TICKETERA_ONBOARDING',
  DEGRA: 'TICKETERA_ABONO_DEGRA',
  'ABONO/DEGRA': 'TICKETERA_ABONO_DEGRA'
};
const SERVICE_ALIASES = { 'ABONO/DEGRA': 'DEGRA' };
const MAX_LENGTHS = {
  titulo_aviso: 200,
  tipo_severidad: 40,
  comentario: 5000
};
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, callback) => {
    if (!IMAGE_EXTENSIONS[file.mimetype] && file.mimetype !== 'application/octet-stream') {
      recordRejectedFile(req, file);
      return callback(new Error('Solo se permiten imágenes JPEG, PNG o WebP.'));
    }
    return callback(null, true);
  }
});

function receiveAlertImage(req, res, next) {
  upload.single('imagen')(req, res, (error) => {
    if (error) {
      recordUploadError(res, error);
      return res.status(400).json({ error: error.message || 'No se pudo recibir la imagen.' });
    }
    return next();
  });
}

function requireServiceAccess(req, res, next) {
  return loadTicketeraAccess(req, res, () => authorizeService(req, res, next));
}

async function authorizeService(req, res, next) {
  const requestedService = typeof req.query.servicio === 'string'
    ? req.query.servicio.trim().toLocaleUpperCase('es')
    : typeof req.body?.servicio === 'string'
      ? req.body.servicio.trim().toLocaleUpperCase('es')
      : '';
  const service = SERVICE_ALIASES[requestedService] || requestedService;
  const requiredTool = SERVICES[service];
  if (!requiredTool) {
    return res.status(400).json({ error: 'El servicio debe ser VENTAS, ONBOARDING o DEGRA.' });
  }

  const email = typeof req.user?.email === 'string' ? req.user.email.trim() : '';
  if (!email) return res.status(401).json({ error: 'No se pudo identificar al usuario autenticado.' });

  try {
    const grantedTools = new Set(req.ticketeraAccess.map((tool) => tool.nombre));
    if (!grantedTools.has(requiredTool)) {
      return res.status(403).json({ error: 'No tienes permisos para acceder a las alertas de este servicio.' });
    }

    req.operationalAlertService = service;
    if (req.method === 'POST') {
      const requestedServices = req.body?.servicios ?? [service];
      let services;
      try {
        services = typeof requestedServices === 'string'
          ? JSON.parse(requestedServices)
          : requestedServices;
      } catch {
        return res.status(400).json({ error: 'La selección de ticketeras no tiene un formato válido.' });
      }
      if (!Array.isArray(services) || !services.length
        || services.some((item) => typeof item !== 'string')) {
        return res.status(400).json({ error: 'Seleccioná al menos una ticketera para mostrar la alerta.' });
      }
      const normalizedServices = services.map((item) => {
        const key = item.trim().toLocaleUpperCase('es');
        return SERVICE_ALIASES[key] || key;
      });
      if (normalizedServices.some((item) => !['VENTAS', 'ONBOARDING', 'DEGRA'].includes(item))) {
        return res.status(400).json({ error: 'Seleccioná únicamente Ventas, Onboarding o Abono/Degra.' });
      }
      if (normalizedServices.length !== 1 || normalizedServices[0] !== service) {
        return res.status(400).json({
          error: 'La alerta solo se puede publicar en la ticketera activa.'
        });
      }
      req.operationalAlertServices = [service];
    }
    return next();
  } catch (error) {
    console.error('Error al verificar el acceso a alertas operativas:', error);
    return res.status(500).json({ error: 'No se pudieron verificar los permisos de alertas operativas.' });
  }
}

function normalizeAlert(alert) {
  if (!alert || typeof alert !== 'object' || Array.isArray(alert)) {
    return { error: 'Los datos de la alerta son obligatorios.' };
  }

  const normalized = {};
  for (const [field, maxLength] of Object.entries(MAX_LENGTHS)) {
    const value = alert[field] ?? '';
    if (typeof value !== 'string') return { error: 'Los campos de la alerta deben ser texto.' };
    normalized[field] = value.trim();
    if (normalized[field].length > maxLength) {
      return { error: `El campo ${field} supera el máximo de ${maxLength} caracteres.` };
    }
  }

  if (!normalized.titulo_aviso || !normalized.tipo_severidad || !normalized.comentario) {
    return { error: 'Título, severidad y comentario son obligatorios.' };
  }
  return { alert: normalized };
}

function isAlertRecord(alert) {
  return alert
    && typeof alert === 'object'
    && !Array.isArray(alert)
    && typeof alert.titulo_aviso === 'string'
    && typeof alert.tipo_severidad === 'string'
    && typeof alert.comentario === 'string'
    && typeof alert.servicio === 'string'
    && (alert.imagen_url === null || typeof alert.imagen_url === 'string')
    && typeof alert.fecha_creacion === 'string';
}

function getStoredImagePath(imageUrl) {
  if (typeof imageUrl !== 'string' || !imageUrl) return null;
  if (!/^https?:\/\//i.test(imageUrl)) return imageUrl;
  if (typeof SUPABASE_URL !== 'string' || !SUPABASE_URL) return null;

  try {
    const url = new URL(imageUrl);
    if (url.origin !== new URL(SUPABASE_URL).origin) return null;
    const prefixes = [
      `/storage/v1/object/sign/${IMAGE_BUCKET}/`,
      `/storage/v1/object/public/${IMAGE_BUCKET}/`
    ];
    const prefix = prefixes.find((value) => url.pathname.startsWith(value));
    return prefix ? decodeURIComponent(url.pathname.slice(prefix.length)) : null;
  } catch {
    return null;
  }
}

router.get('/alertas-operativas', requireServiceAccess, async (req, res) => {
  const severity = typeof req.query.tipo_severidad === 'string'
    ? req.query.tipo_severidad.trim()
    : null;
  if (severity && severity.length > MAX_LENGTHS.tipo_severidad) {
    return res.status(400).json({ error: 'La severidad no puede superar los 40 caracteres.' });
  }

  try {
    const { data, error } = await supabase.rpc('obtener_alertas_operativas', {
      p_servicio: req.operationalAlertService,
      p_tipo_severidad: severity
    });
    if (error) {
      console.error('Error al obtener alertas operativas:', error);
      return res.status(500).json({ error: 'No se pudieron obtener las alertas operativas.' });
    }
    if (!Array.isArray(data) || data.some((alert) => !isAlertRecord(alert))) {
      console.error('obtener_alertas_operativas devolvió una respuesta inválida.');
      return res.status(502).json({ error: 'La respuesta de alertas operativas tiene un formato inválido.' });
    }
    if (data.some((alert) => {
      const services = Array.isArray(alert.servicios) ? alert.servicios : [alert.servicio];
      return !services.some((service) => typeof service === 'string'
        && (SERVICE_ALIASES[service.trim().toUpperCase()] || service.trim().toUpperCase()) === req.operationalAlertService);
    })) {
      console.error('obtener_alertas_operativas devolvio alertas fuera de la ticketera solicitada.');
      return res.status(502).json({ error: 'La respuesta contiene alertas fuera de la ticketera solicitada.' });
    }
    const alerts = data.map((alert) => ({
      ...alert,
      imagen_url: null,
      tiene_imagen: Boolean(alert.imagen_url)
    }));
    return res.json(alerts);
  } catch (error) {
    console.error('Error inesperado al obtener alertas operativas:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
});

router.get('/alertas-operativas/:id/imagen', requireServiceAccess, async (req, res) => {
  const alertId = Number(req.params.id);
  if (!Number.isSafeInteger(alertId) || alertId <= 0) {
    return res.status(400).json({ error: 'El ID de la alerta debe ser un número válido.' });
  }

  try {
    const { data: alerts, error } = await supabase.rpc('obtener_alertas_operativas', {
      p_servicio: req.operationalAlertService,
      p_tipo_severidad: null
    });
    if (error) throw error;
    if (!Array.isArray(alerts) || alerts.some((alert) => !isAlertRecord(alert))) {
      return res.status(502).json({ error: 'No se pudo verificar la alerta solicitada.' });
    }

    const alert = alerts.find((item) => String(item.id) === String(alertId));
    const services = Array.isArray(alert?.servicios) ? alert.servicios : alert ? [alert.servicio] : [];
    const belongsToService = services.some((service) => typeof service === 'string'
      && (SERVICE_ALIASES[service.trim().toUpperCase()] || service.trim().toUpperCase())
        === req.operationalAlertService);
    if (!alert || !belongsToService) {
      return res.status(404).json({ error: 'No se encontró la imagen solicitada.' });
    }

    const imagePath = getStoredImagePath(alert.imagen_url);
    const serviceImagePrefix = `alertas-operativas/${req.operationalAlertService.toLocaleLowerCase('es')}/`;
    if (!imagePath || !imagePath.startsWith(serviceImagePrefix)) {
      return res.status(404).json({ error: 'No se encontró la imagen solicitada.' });
    }
    const contentType = Object.entries(IMAGE_EXTENSIONS)
      .find(([, extension]) => imagePath.toLowerCase().endsWith(extension))?.[0];
    if (!contentType) {
      return res.status(415).json({ error: 'El tipo de imagen almacenada no es válido.' });
    }

    await streamStorageObject({
      supabase,
      bucket: IMAGE_BUCKET,
      path: imagePath,
      res,
      contentType
    });
  } catch (error) {
    console.error('Error al servir la imagen de alerta operativa:', error);
    if (res.headersSent) return res.destroy(error);
    res.status(error.status || 500).json({
      error: error.status === 404
        ? 'No se encontró la imagen solicitada.'
        : 'No se pudo cargar la imagen de la alerta.'
    });
  }
});

router.post('/alertas-operativas', imageUploadQueue, receiveAlertImage, requireServiceAccess, withImageUpload(async (req, res) => {
  if (!ticketPermissions(req.user).createAlert) {
    return res.status(403).json({ error: 'Solo los perfiles de gestión pueden cargar alertas operativas.' });
  }
  const normalized = normalizeAlert(req.body);
  if (normalized.error) return res.status(400).json({ error: normalized.error });

  let uploadedImagePath = null;
  try {
    const image = req.file ? await optimizeImage(req.file, { requestContext: imageRequestContext(req) }) : null;
    const imagePath = image
      ? `alertas-operativas/${req.operationalAlertServices[0].toLocaleLowerCase('es')}/${randomUUID()}${image.extension}`
      : null;
    if (image && imagePath) {
      const { error: uploadError } = await supabase.storage
        .from(IMAGE_BUCKET)
        .upload(imagePath, image.buffer, {
          contentType: image.contentType,
          upsert: false
        });
      if (uploadError) throw uploadError;
      uploadedImagePath = imagePath;
    }

    const { data, error } = await supabase.rpc('crear_alerta_operativa_multi', {
      p_titulo_aviso: normalized.alert.titulo_aviso,
      p_tipo_severidad: normalized.alert.tipo_severidad,
      p_comentario: normalized.alert.comentario,
      p_servicios: req.operationalAlertServices,
      p_imagen_url: imagePath
    });
    if (error) {
      console.error('Error al crear alerta operativa:', error);
      if (uploadedImagePath) {
        const { error: cleanupError } = await supabase.storage.from(IMAGE_BUCKET).remove([uploadedImagePath]);
        if (cleanupError) console.error('No se pudo limpiar la imagen de una alerta fallida:', cleanupError);
        uploadedImagePath = null;
      }
      return res.status(500).json({ error: 'No se pudo crear la alerta operativa.' });
    }
    const alert = Array.isArray(data) && data.length === 1 ? data[0] : data;
    if (!isAlertRecord(alert)) {
      console.error('crear_alerta_operativa devolvió una respuesta inválida:', data);
      return res.status(502).json({ error: 'La alerta se creó, pero la respuesta no tiene el formato esperado.' });
    }
    uploadedImagePath = null;
    return res.status(201).json({
      ...alert,
      imagen_url: null,
      tiene_imagen: Boolean(imagePath)
    });
  } catch (error) {
    if (error instanceof ImageValidationError) {
      res.locals.securityContext = { imagen_rechazada: error.imageContext };
      return res.status(400).json({ error: error.message });
    }
    console.error('Error inesperado al crear alerta operativa:', error);
    if (uploadedImagePath) {
      const { error: cleanupError } = await supabase.storage.from(IMAGE_BUCKET).remove([uploadedImagePath]);
      if (cleanupError) console.error('No se pudo limpiar la imagen de una alerta fallida:', cleanupError);
    }
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
}));

router.delete('/alertas-operativas/:id', requireServiceAccess, async (req, res) => {
  if (!ticketPermissions(req.user).deleteAlert) {
    return res.status(403).json({ error: 'Los agentes no pueden eliminar alertas operativas.' });
  }

  const alertId = Number(req.params.id);
  if (!Number.isSafeInteger(alertId) || alertId <= 0) {
    return res.status(400).json({ error: 'El ID de la alerta debe ser un número válido.' });
  }

  try {
    const { data: alerts, error: scopeError } = await supabase.rpc('obtener_alertas_operativas', {
      p_servicio: req.operationalAlertService,
      p_tipo_severidad: null
    });
    if (scopeError) throw scopeError;
    if (!Array.isArray(alerts) || alerts.some((alert) => !isAlertRecord(alert))) {
      console.error('Respuesta inválida al verificar la ticketera de la alerta.');
      return res.status(502).json({ error: 'No se pudo verificar la ticketera de la alerta.' });
    }
    const alert = alerts.find((item) => String(item.id) === String(alertId));
    if (!alert) {
      return res.status(404).json({ error: 'No existe una alerta con ese ID en la ticketera activa.' });
    }
    const destinations = Array.isArray(alert.servicios) ? alert.servicios : [alert.servicio];
    const services = destinations.map((value) => typeof value === 'string'
      ? SERVICE_ALIASES[value.trim().toUpperCase()] || value.trim().toUpperCase()
      : '');
    if (!services.includes(req.operationalAlertService)
      || services.some((service) => !SERVICES[service]
        || !req.ticketeraAccess.some((tool) => tool.nombre === SERVICES[service]))) {
      return res.status(403).json({ error: 'No tienes permisos para eliminar alertas de otra ticketera.' });
    }
    const { data, error } = await supabase.rpc('eliminar_alerta_operativa', { p_id: alertId });
    if (error) {
      console.error('Error al eliminar alerta operativa:', error);
      if (typeof error.message === 'string' && error.message.includes('No existe una alerta')) {
        return res.status(404).json({ error: 'No existe una alerta con ese ID.' });
      }
      return res.status(500).json({ error: 'No se pudo eliminar la alerta operativa.' });
    }

    if (!data || typeof data !== 'object' || Array.isArray(data)
      || data.estado !== 'ok'
      || !data.alerta || typeof data.alerta !== 'object' || Array.isArray(data.alerta)) {
      console.error('eliminar_alerta_operativa devolvió una respuesta inválida:', data);
      return res.status(502).json({ error: 'La alerta se eliminó, pero la respuesta no tiene el formato esperado.' });
    }

    const imagePath = typeof data.alerta.imagen_url === 'string'
      && !/^https?:\/\//i.test(data.alerta.imagen_url)
      ? data.alerta.imagen_url
      : null;
    if (imagePath) {
      const { error: imageError } = await supabase.storage
        .from(IMAGE_BUCKET)
        .remove([imagePath]);
      if (imageError) {
        console.error(`La alerta ${alertId} se eliminó, pero no se pudo eliminar su imagen:`, imageError);
        return res.status(500).json({
          error: 'La alerta se eliminó, pero no se pudo borrar su imagen del almacenamiento.'
        });
      }
    }

    return res.json({
      estado: data.estado,
      mensaje: data.mensaje || 'Alerta eliminada correctamente.',
      alerta: data.alerta
    });
  } catch (error) {
    console.error('Error inesperado al eliminar alerta operativa:', error);
    return res.status(500).json({ error: 'Error interno del servidor.' });
  }
});

module.exports = router;
