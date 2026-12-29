function recordRejectedFile(req, file) {
  req.res.locals.securityContext = {
    ...req.res.locals.securityContext,
    archivo_rechazado: {
      nombre: String(file.originalname || '').slice(0, 255),
      tipo_declarado: file.mimetype,
      campo: file.fieldname
    }
  };
}

function recordUploadError(res, error) {
  res.locals.securityContext = {
    ...res.locals.securityContext,
    error_carga: { codigo: error.code, campo: error.field }
  };
}

module.exports = { recordRejectedFile, recordUploadError };
