const MAX_ACTIVE = 2;
const MAX_WAITING = 4;
const WAIT_MS = 15_000;
let active = 0;
const waiting = [];

function busy(res) {
  res.locals.securityErrorType = 'image_queue_busy';
  console.warn('Cola de imágenes saturada o tiempo de espera agotado.');
  res.set('Retry-After', '15').status(503).json({
    error: 'El servidor está procesando otras imágenes. Intentá nuevamente en unos segundos.'
  });
}

function drain() {
  while (active < MAX_ACTIVE && waiting.length) waiting.shift().grant();
}

function imageUploadQueue(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  const started = Date.now();

  function grant() {
    if (res.destroyed || res.writableEnded) return;
    active++;
    const state = { running: false, ended: false, released: false };
    res.locals.imageUploadSlot = state;
    state.release = () => {
      if (state.released || !state.ended || state.running) return;
      state.released = true;
      active--;
      console.info('Carga de imágenes finalizada:', JSON.stringify({
        ruta: (req.originalUrl || req.url).split('?')[0],
        estado: res.statusCode,
        espera_ms: granted - started,
        duracion_ms: Date.now() - started
      }));
      drain();
    };
    const granted = Date.now();
    const finish = () => { state.ended = true; state.release(); };
    res.once('finish', finish);
    res.once('close', finish);
    next();
  }

  if (active < MAX_ACTIVE) return grant();
  if (waiting.length >= MAX_WAITING) return busy(res);

  const entry = {
    grant: () => { cleanup(); grant(); }
  };
  const cleanup = () => {
    clearTimeout(timer);
    res.off('close', disconnected);
    const index = waiting.indexOf(entry);
    if (index !== -1) waiting.splice(index, 1);
  };
  const disconnected = () => cleanup();
  const timer = setTimeout(() => { cleanup(); if (!res.destroyed) busy(res); }, WAIT_MS);
  res.once('close', disconnected);
  waiting.push(entry);
}

function withImageUpload(handler) {
  return async (req, res, next) => {
    const state = res.locals.imageUploadSlot;
    if (state?.released || res.destroyed) return;
    if (state) state.running = true;
    try {
      await handler(req, res, next);
    } catch (error) {
      next(error);
    } finally {
      if (state) {
        state.running = false;
        state.release();
      }
    }
  };
}

function imageRequestContext(req) {
  return {
    ruta: (req.originalUrl || req.url).split('?')[0].slice(0, 300),
    usuario_id: typeof req.user?.sub === 'string' ? req.user.sub.slice(0, 200) : null,
    usuario_email: typeof req.user?.email === 'string' ? req.user.email.slice(0, 254) : null
  };
}

module.exports = { imageUploadQueue, withImageUpload, imageRequestContext };
