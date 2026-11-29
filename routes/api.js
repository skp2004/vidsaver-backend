const express = require('express');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4, validate: isUuid } = require('uuid');
const { body, param, validationResult } = require('express-validator');

const { sanitizeRequest } = require('../middleware/sanitizer');
const { downloadRateLimiter } = require('../middleware/rateLimiter');
const {
  MediaError,
  getVideoInfo,
  downloadMedia,
  cancelDownloadProcess,
  checkDependencies,
} = require('../utils/ytdlp');
const { deleteFile } = require('../utils/cleanup');

const router = express.Router();

const MAX_CONCURRENT_DOWNLOADS = parseInt(process.env.MAX_CONCURRENT_DOWNLOADS, 10) || 10;

// Map<downloadId, { status, progress, speed, eta, filename, filePath, error, proc, createdAt }>
const downloads = new Map();

function getTempDir() {
  return path.resolve(process.env.TEMP_DIR || path.join(__dirname, '..', 'temp'));
}

function cleanupSessionFiles(downloadId) {
  const tempDir = getTempDir();
  try {
    if (!fs.existsSync(tempDir)) return;
    const files = fs.readdirSync(tempDir);
    for (const f of files) {
      if (f.startsWith(downloadId)) {
        deleteFile(path.join(tempDir, f));
      }
    }
  } catch {
    // Ignore cleanup errors
  }
}

function countActiveDownloads() {
  let count = 0;
  for (const entry of downloads.values()) {
    if (entry.status === 'downloading' || entry.status === 'converting') {
      count++;
    }
  }
  return count;
}

// Periodically prune stale map entries older than 1 hour
setInterval(() => {
  const oneHourAgo = Date.now() - 60 * 60 * 1000;
  for (const [id, entry] of downloads.entries()) {
    if (entry.createdAt < oneHourAgo && entry.status !== 'downloading') {
      if (entry.filePath) deleteFile(entry.filePath);
      downloads.delete(id);
    }
  }
}, 15 * 60 * 1000).unref();

/**
 * Helper to return the first express-validator error cleanly.
 */
function handleValidationErrors(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg, code: 'VALIDATION_ERROR' });
  }
  next();
}

/**
 * GET /api/health
 * Reports server status and availability of yt-dlp & ffmpeg.
 */
router.get('/health', async (req, res, next) => {
  try {
    const deps = await checkDependencies();
    res.json({
      status: deps.ytdlp ? 'ok' : 'degraded',
      dependencies: deps,
      activeDownloads: countActiveDownloads(),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/info
 * Fetch metadata and available formats for a media URL (cached for 5 mins).
 */
router.post(
  '/info',
  sanitizeRequest,
  [
    body('url')
      .isURL({ protocols: ['http', 'https'], require_protocol: true })
      .withMessage('Valid HTTP/HTTPS URL is required.'),
  ],
  handleValidationErrors,
  async (req, res, next) => {
    try {
      const info = await getVideoInfo(req.body.url);
      res.json(info);
    } catch (err) {
      if (err instanceof MediaError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  }
);

/**
 * POST /api/download
 * Initiate a media download in the background and return a tracking downloadId.
 */
router.post(
  '/download',
  downloadRateLimiter,
  sanitizeRequest,
  [
    body('url')
      .isURL({ protocols: ['http', 'https'], require_protocol: true })
      .withMessage('Valid URL is required.'),
    body('type').optional().isIn(['video', 'audio']).withMessage('Type must be video or audio.'),
    body('format').optional().isIn(['mp4', 'webm', 'mp3', 'm4a', 'wav']).withMessage('Unsupported format.'),
    body('quality').optional().isString().isLength({ max: 20 }),
    body('startTime').optional({ nullable: true }).isFloat({ min: 0 }).withMessage('Invalid start time.'),
    body('endTime').optional({ nullable: true }).isFloat({ min: 0 }).withMessage('Invalid end time.'),
  ],
  handleValidationErrors,
  (req, res) => {
    if (countActiveDownloads() >= MAX_CONCURRENT_DOWNLOADS) {
      return res.status(503).json({
        error: 'Server is currently busy with other downloads. Please try again in a moment.',
        code: 'SERVER_BUSY',
      });
    }

    const {
      url,
      type = 'video',
      quality = '1080p',
      format = 'mp4',
      title = 'media',
      startTime = null,
      endTime = null,
    } = req.body;

    const parsedStart = startTime !== null && startTime !== undefined ? Number(startTime) : null;
    const parsedEnd = endTime !== null && endTime !== undefined ? Number(endTime) : null;

    if (parsedStart !== null && parsedEnd !== null && parsedEnd <= parsedStart) {
      return res.status(400).json({
        error: 'End time must be greater than start time.',
        code: 'VALIDATION_ERROR',
      });
    }
    const downloadId = uuidv4();
    const tempDir = getTempDir();

    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    const safeTitle =
      String(title)
        .replace(/[^a-zA-Z0-9_\- ]/g, '')
        .trim()
        .slice(0, 60) || 'media';

    const outputTemplate = path.join(tempDir, `${downloadId}.%(ext)s`);

    downloads.set(downloadId, {
      status: 'downloading',
      progress: 0,
      speed: '',
      eta: '',
      filename: `${safeTitle}.${format}`,
      filePath: null,
      error: null,
      proc: null,
      createdAt: Date.now(),
    });

    const proc = downloadMedia({
      url,
      type,
      quality,
      format,
      startTime: parsedStart,
      endTime: parsedEnd,
      outputTemplate,
      onProgress: (data) => {
        const current = downloads.get(downloadId);
        if (!current || current.status === 'cancelled') return;
        current.status = data.status;
        current.progress = data.progress;
        current.speed = data.speed;
        current.eta = data.eta;
      },
      onComplete: (filePath) => {
        const current = downloads.get(downloadId);
        if (!current || current.status === 'cancelled') {
          deleteFile(filePath);
          return;
        }
        const actualExt = path.extname(filePath) || `.${format}`;
        current.status = 'completed';
        current.progress = 100;
        current.speed = '';
        current.eta = '00:00';
        current.filePath = filePath;
        current.filename = `${safeTitle}${actualExt}`;
        current.proc = null;
      },
      onError: (err) => {
        const current = downloads.get(downloadId);
        cleanupSessionFiles(downloadId);
        if (!current || current.status === 'cancelled') return;
        current.status = 'error';
        current.error = err.message || 'Download failed.';
        current.proc = null;
      },
    });

    const entry = downloads.get(downloadId);
    if (entry) {
      entry.proc = proc;
    }

    res.status(202).json({ downloadId, status: 'downloading' });
  }
);

/**
 * GET /api/progress/:id
 * Poll the current status and progress of a download.
 */
router.get(
  '/progress/:id',
  [param('id').custom((val) => isUuid(val)).withMessage('Invalid download ID.')],
  handleValidationErrors,
  (req, res) => {
    const entry = downloads.get(req.params.id);
    if (!entry) {
      return res.status(404).json({ error: 'Download session not found or expired.', code: 'SESSION_NOT_FOUND' });
    }

    res.json({
      status: entry.status,
      progress: entry.progress,
      speed: entry.speed,
      eta: entry.eta,
      filename: entry.filename,
      error: entry.error,
    });
  }
);

/**
 * GET /api/download/:id/file
 * Stream the completed file to the client and delete the temp file afterwards.
 */
router.get(
  '/download/:id/file',
  [param('id').custom((val) => isUuid(val)).withMessage('Invalid download ID.')],
  handleValidationErrors,
  (req, res) => {
    const entry = downloads.get(req.params.id);
    if (!entry) {
      return res.status(404).json({ error: 'Download session not found or expired.', code: 'SESSION_NOT_FOUND' });
    }

    if (entry.status !== 'completed' || !entry.filePath || !fs.existsSync(entry.filePath)) {
      return res.status(409).json({ error: 'File is not ready yet or has already been removed.', code: 'FILE_NOT_READY' });
    }

    const filePath = entry.filePath;
    let cleaned = false;
    const cleanupOnce = () => {
      if (cleaned) return;
      cleaned = true;
      setTimeout(() => {
        deleteFile(filePath);
        downloads.delete(req.params.id);
      }, 5000).unref();
    };

    res.on('close', cleanupOnce);

    res.download(filePath, entry.filename, (err) => {
      if (err && !res.headersSent) {
        res.status(500).json({ error: 'Failed to stream file.', code: 'STREAM_ERROR' });
      }
      cleanupOnce();
    });
  }
);

/**
 * POST /api/download/:id/cancel
 * Cancel an active download and remove any partial temporary files.
 */
router.post(
  '/download/:id/cancel',
  [param('id').custom((val) => isUuid(val)).withMessage('Invalid download ID.')],
  handleValidationErrors,
  (req, res) => {
    const entry = downloads.get(req.params.id);
    if (!entry) {
      return res.status(404).json({ error: 'Download session not found.', code: 'SESSION_NOT_FOUND' });
    }

    entry.status = 'cancelled';
    if (entry.proc) {
      cancelDownloadProcess(entry.proc);
      entry.proc = null;
    }

    cleanupSessionFiles(req.params.id);
    res.json({ success: true, status: 'cancelled' });
  }
);

module.exports = router;
