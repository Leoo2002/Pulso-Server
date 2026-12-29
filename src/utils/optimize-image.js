const sharp = require('sharp');

const MAX_DIMENSION = 1920;
const INPUT_OPTIONS = { limitInputPixels: 40_000_000, failOn: 'warning' };
const FORMATS = {
  jpeg: { contentType: 'image/jpeg', extension: '.jpg' },
  png: { contentType: 'image/png', extension: '.png' },
  webp: { contentType: 'image/webp', extension: '.webp' }
};
const ALLOWED_INPUT_TYPES = [...Object.values(FORMATS).map(format => format.contentType), 'application/octet-stream'];

class ImageValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ImageValidationError';
  }
}

async function optimizeImage(file, { allowedInputTypes = ALLOWED_INPUT_TYPES, requestContext = {} } = {}) {
  let metadata;
  let pixels;
  try {
    if (!ALLOWED_INPUT_TYPES.includes(file.mimetype)) {
      throw new ImageValidationError('El tipo declarado de la imagen no está permitido.');
    }
    const image = sharp(file.buffer, INPUT_OPTIONS);
    metadata = await image.metadata();
    const format = FORMATS[metadata.format];
    if (!format || !allowedInputTypes.includes(format.contentType)) {
      throw new ImageValidationError('El formato real de la imagen no está permitido.');
    }
    if ((metadata.pages || 1) !== 1) {
      throw new ImageValidationError('Solo se permiten imágenes estáticas, sin animación.');
    }
    pixels = await image.rotate()
      .resize(MAX_DIMENSION, MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch (error) {
    const validationError = error instanceof ImageValidationError ? error : new ImageValidationError(
      'No se pudo leer la imagen. Usá un JPG, PNG o WebP válido de hasta 40 megapíxeles.'
    );
    validationError.imageContext = {
      nombre: String(file.originalname || '').slice(0, 255),
      tipo_declarado: file.mimetype,
      formato_detectado: metadata?.format || 'No detectado',
      tamano_bytes: file.buffer.length,
      ancho: metadata?.width,
      alto: metadata?.height,
      paginas: metadata?.pages,
      motivo_tecnico: error instanceof ImageValidationError ? error.message : error.message?.slice(0, 500)
    };
    throw validationError;
  }

  const raw = {
    width: pixels.info.width,
    height: pixels.info.height,
    channels: pixels.info.channels
  };
  const encoder = () => sharp(pixels.data, { raw });
  let buffer = await encoder().webp({ quality: 82, effort: 4, smartSubsample: true }).toBuffer();
  let format = FORMATS.webp;

  if (buffer.length >= file.buffer.length) {
    const originalFormat = metadata.format === 'jpeg'
      ? encoder().jpeg({ quality: 85, mozjpeg: true })
      : metadata.format === 'png'
        ? encoder().png({ compressionLevel: 9 })
        : null;
    if (originalFormat) {
      const alternative = await originalFormat.toBuffer();
      if (alternative.length < buffer.length) {
        buffer = alternative;
        format = FORMATS[metadata.format];
      }
    }
  }

  if (FORMATS[metadata.format].contentType !== file.mimetype) {
    console.warn('La imagen reprocesada tiene un formato diferente al declarado.', JSON.stringify({
      ...requestContext,
      tipo_declarado: file.mimetype,
      formato_detectado: metadata.format
    }));
  }

  const originalName = file.originalname.replace(/[\\/]/g, '_');
  const stem = originalName.replace(/\.[^.]*$/, '').slice(0, 140) || 'imagen';
  return {
    buffer,
    contentType: format.contentType,
    extension: format.extension,
    size: buffer.length,
    name: `${stem}${format.extension}`
  };
}

module.exports = { optimizeImage, ImageValidationError };
