require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const fs = require('fs');
const path = require('path');

const apiRoutes = require('./routes/api');
const { apiRateLimiter } = require('./middleware/rateLimiter');
const { startCleanupScheduler } = require('./utils/cleanup');
const { checkDependencies } = require('./utils/ytdlp');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3001;
const TEMP_DIR = path.resolve(process.env.TEMP_DIR || path.join(__dirname, 'temp'));
const CLEANUP_INTERVAL_MINUTES = parseInt(process.env.CLEANUP_INTERVAL_MINUTES, 10) || 30;

// Ensure temp directory exists on startup
if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}

// Trust reverse proxy headers (for accurate rate-limiting behind Render/Nginx/Vercel)
app.set('trust proxy', 1);

// Security headers
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// CORS configuration (supports comma-separated FRONTEND_URL, strips trailing slashes, or allows all if unset/'*')
const rawOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const corsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests (curl, health checks) or when FRONTEND_URL is unset or '*'
    if (!origin || rawOrigins.length === 0 || rawOrigins.includes('*')) {
      return callback(null, true);
    }
    const normalized = origin.replace(/\/+$/, '');
    const defaultAllowed = [
      'http://localhost:5173',
      'https://vidsaver.syncus.cc',
      'https://www.vidsaver.syncus.cc',
    ];
    if (rawOrigins.includes(normalized) || defaultAllowed.includes(normalized)) {
      return callback(null, true);
    }
    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Body parser with strict size limits
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Global API rate limiter
app.use('/api', apiRateLimiter);

// Root status endpoint (HTTP 200)
app.get('/', (req, res) => {
  res.status(200).json({
    status: 'ok',
    service: 'VidSaver Backend API',
    health: '/api/health',
    timestamp: new Date().toISOString(),
  });
});

// Mount API routes
app.use('/api', apiRoutes);

// 404 handler for unknown routes
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found.', code: 'NOT_FOUND' });
});

// Global error-handling middleware (handles malformed JSON, MediaError, and unexpected errors)
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON payload.', code: 'INVALID_JSON' });
  }

  const status = err.statusCode || err.status || 500;
  if (status >= 500) {
    console.error('[Server Error]', err.stack || err.message);
  }

  res.status(status).json({
    error: err.message || 'An unexpected internal server error occurred.',
    code: err.code || 'INTERNAL_ERROR',
  });
});

// Start periodic temp file cleanup
const cleanupTimer = startCleanupScheduler(TEMP_DIR, CLEANUP_INTERVAL_MINUTES);

// Start HTTP server
const server = app.listen(PORT, async () => {
  console.log(`VidSaver Backend running on http://localhost:${PORT}`);
  console.log(`Allowed CORS origins: ${rawOrigins.length ? rawOrigins.join(', ') : '* (all)'}`);
  console.log(`Temp directory: ${TEMP_DIR}`);

  const deps = await checkDependencies();
  console.log(`[Dependencies] yt-dlp: ${deps.ytdlp ? 'OK' : 'MISSING'} | ffmpeg: ${deps.ffmpeg ? 'OK' : 'MISSING'}`);
});

// Graceful shutdown
function shutdown(signal) {
  console.log(`\nReceived ${signal}. Shutting down gracefully...`);
  clearInterval(cleanupTimer);
  server.close(() => {
    console.log('HTTP server closed.');
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]', err);
  shutdown('uncaughtException');
});
