const jwtValidation = require('./jwt-validation');
const { validateQueryParams, validateRequestBody } = require('./security-validation.middleware');

function registerRequestValidation(app) {
  app.use('/api', jwtValidation);
  app.use('/auth/validar-acceso', jwtValidation);
  app.use('/auth/recargar-storage', jwtValidation);
  app.use(validateQueryParams, validateRequestBody);
}

module.exports = registerRequestValidation;
