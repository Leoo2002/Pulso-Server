// Configuración de CORS del servidor
const corsOptions = {
  origin: [
    process.env.FRONTEND_URL,
    'https://pulso-arg.netlify.app',
    'https://pulso-arg.vercel.app',
    'http://localhost:4200',
    'http://localhost:3000'
  ],  
  credentials: true,
  exposedHeaders: ['Server-Timing'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'X-KPI-Formato']
};

module.exports = corsOptions;
