const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
const FFMPEG_BIN = process.env.FFMPEG_PATH || '';

function resolveCookiesPath() {
  if (process.env.YTDLP_COOKIES_FILE && fs.existsSync(process.env.YTDLP_COOKIES_FILE)) {
    return process.env.YTDLP_COOKIES_FILE;
  }
  if (process.env.YTDLP_COOKIES) {
    const cookiesPath = path.join(path.resolve(process.env.TEMP_DIR || path.join(__dirname, '..', 'temp')), 'ytdlp-cookies.txt');
    try {
      fs.mkdirSync(path.dirname(cookiesPath), { recursive: true });
      fs.writeFileSync(cookiesPath, process.env.YTDLP_COOKIES.replace(/\\n/g, '\n'), 'utf8');
      return cookiesPath;
    } catch {
      return null;
    }
  }
  return null;
}

function getPlatformArgs(url) {
  const extra = [];
  const cookiesPath = resolveCookiesPath();
  if (cookiesPath) {
    extra.push('--cookies', cookiesPath);
  }
  if (/youtube\.com|youtu\.be/i.test(url)) {
    extra.push('--extractor-args', 'youtube:player_client=android_vr,tv_embedded,web');
  }
  return extra;
}

/**
 * Custom Error class carrying an HTTP status code for clean API responses.
 */
class MediaError extends Error {
  constructor(message, statusCode = 422, code = 'MEDIA_ERROR') {
    super(message);
    this.name = 'MediaError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

// ── In-memory TTL Cache for /api/info (5 minutes, max 100 entries) ───────────
const INFO_CACHE_TTL_MS = 5 * 60 * 1000;
const INFO_CACHE_MAX = 100;
const infoCache = new Map();

function getCachedInfo(url) {
  const entry = infoCache.get(url);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    infoCache.delete(url);
    return null;
  }
  return entry.data;
}

function setCachedInfo(url, data) {
  if (infoCache.size >= INFO_CACHE_MAX) {
    const oldestKey = infoCache.keys().next().value;
    infoCache.delete(oldestKey);
  }
  infoCache.set(url, { data, expiresAt: Date.now() + INFO_CACHE_TTL_MS });
}

/**
 * Check if a binary (yt-dlp / ffmpeg) is available on the system.
 */
function checkBinary(bin, args = ['--version']) {
  return new Promise((resolve) => {
    const proc = spawn(bin, args, { windowsHide: true });
    proc.on('error', () => resolve(false));
    proc.on('close', (code) => resolve(code === 0));
  });
}

async function checkDependencies() {
  const [ytdlp, ffmpeg] = await Promise.all([
    checkBinary(YTDLP_BIN, ['--version']),
    checkBinary(FFMPEG_BIN || 'ffmpeg', ['-version']),
  ]);
  return { ytdlp, ffmpeg };
}

/**
 * Map raw yt-dlp stderr output to a structured MediaError with accurate HTTP status.
 */
function classifyYtDlpError(stderr = '') {
  const msg = stderr.trim();
  const lower = msg.toLowerCase();

  if (lower.includes('unsupported url')) {
    return new MediaError('This URL is not supported. Please check the link and try again.', 400, 'UNSUPPORTED_URL');
  }
  if (lower.includes('not a bot') || lower.includes('confirm you’re not a bot') || lower.includes("confirm you're not a bot")) {
    return new MediaError(
      'YouTube temporarily blocked the server IP with a bot check. Please try again shortly or configure YTDLP_COOKIES on the server.',
      403,
      'BOT_CHECK'
    );
  }
  if (lower.includes('private video') || lower.includes('sign in') || lower.includes('login') || lower.includes('cookies')) {
    return new MediaError('This media is private or requires authentication.', 403, 'AUTH_REQUIRED');
  }
  if (lower.includes('age-restricted') || lower.includes('confirm your age')) {
    return new MediaError('This media is age-restricted and cannot be accessed.', 403, 'AGE_RESTRICTED');
  }
  if (lower.includes('geo') || lower.includes('not available in your country')) {
    return new MediaError('This media is geo-restricted and unavailable from the server region.', 403, 'GEO_RESTRICTED');
  }
  if (lower.includes('video unavailable') || lower.includes('has been removed') || lower.includes('http error 404') || lower.includes('not found')) {
    return new MediaError('This media is unavailable or has been removed.', 404, 'NOT_FOUND');
  }
  if (lower.includes('http error 429') || lower.includes('too many requests')) {
    return new MediaError('The source platform is temporarily rate-limiting requests. Please try again shortly.', 429, 'UPSTREAM_RATE_LIMIT');
  }
  if (lower.includes('file is larger than max-filesize') || lower.includes('max-filesize')) {
    const maxMb = parseInt(process.env.MAX_FILE_SIZE_MB, 10) || 500;
    return new MediaError(`File size exceeds the maximum allowed limit of ${maxMb} MB.`, 413, 'FILE_TOO_LARGE');
  }
  if (lower.includes('timed out') || lower.includes('connection reset') || lower.includes('unable to download webpage')) {
    return new MediaError('Network error or timeout while reaching the source platform. Please try again.', 504, 'UPSTREAM_TIMEOUT');
  }
  if (lower.includes('ffmpeg') || lower.includes('ffprobe')) {
    return new MediaError('Media conversion failed because ffmpeg is missing or encountered an error.', 500, 'FFMPEG_ERROR');
  }

  const lastLine = msg.split('\n').filter(Boolean).pop() || 'Could not process this media URL.';
  return new MediaError(lastLine.replace(/^ERROR:\s*/i, ''), 422, 'EXTRACTION_FAILED');
}

/**
 * Detect platform name from a URL or yt-dlp extractor string.
 */
function detectPlatform(url, extractor = '') {
  const combined = `${url} ${extractor}`.toLowerCase();
  if (combined.includes('youtube.com') || combined.includes('youtu.be') || combined.includes('youtube')) return 'youtube';
  if (combined.includes('vimeo.com') || combined.includes('vimeo')) return 'vimeo';
  if (combined.includes('twitter.com') || combined.includes('x.com') || combined.includes('twitter')) return 'twitter';
  if (combined.includes('instagram.com') || combined.includes('instagram')) return 'instagram';
  if (combined.includes('facebook.com') || combined.includes('fb.watch') || combined.includes('facebook')) return 'facebook';
  if (combined.includes('tiktok.com') || combined.includes('tiktok')) return 'tiktok';
  if (combined.includes('soundcloud.com') || combined.includes('soundcloud')) return 'soundcloud';
  if (combined.includes('twitch.tv') || combined.includes('twitch')) return 'twitch';
  if (combined.includes('reddit.com') || combined.includes('redd.it') || combined.includes('reddit')) return 'reddit';
  if (combined.includes('dailymotion.com') || combined.includes('dailymotion')) return 'dailymotion';
  if (combined.includes('pinterest.com') || combined.includes('pinterest')) return 'pinterest';
  if (combined.includes('bilibili.com') || combined.includes('bilibili')) return 'bilibili';
  return 'unknown';
}

function formatDuration(seconds) {
  if (!seconds || isNaN(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatFileSize(bytes) {
  if (!bytes || isNaN(bytes) || bytes <= 0) return 'Unknown';
  const units = ['B', 'KB', 'MB', 'GB'];
  const k = 1024;
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  const val = bytes / Math.pow(k, i);
  return `${val.toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}

function estimateSize(tbrKbps, durationSec) {
  if (!tbrKbps || !durationSec) return null;
  return Math.round(((tbrKbps * 1000) / 8) * durationSec);
}

/**
 * Run `yt-dlp --dump-json` (with 5-min cache) and return normalized metadata + available formats.
 */
function getVideoInfo(url) {
  const cached = getCachedInfo(url);
  if (cached) {
    return Promise.resolve(cached);
  }

  return new Promise((resolve, reject) => {
    const args = [
      '--dump-json',
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      '--socket-timeout',
      '15',
      '--retries',
      '2',
      ...getPlatformArgs(url),
      url,
    ];

    const proc = spawn(YTDLP_BIN, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';

    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new MediaError('Fetching media information timed out. The site may be slow or unreachable.', 504, 'TIMEOUT'));
    }, 30000);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      if (err.code === 'ENOENT') {
        return reject(new MediaError('yt-dlp is not installed or not found on the server.', 503, 'DEPENDENCY_MISSING'));
      }
      reject(new MediaError(`Failed to execute yt-dlp: ${err.message}`, 500, 'EXEC_ERROR'));
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        return reject(classifyYtDlpError(stderr));
      }

      try {
        const info = JSON.parse(stdout);
        const duration = info.duration || 0;
        const maxDuration = parseInt(process.env.MAX_DURATION_SECONDS, 10) || 7200;

        if (duration > maxDuration) {
          return reject(
            new MediaError(
              `Media duration exceeds the maximum allowed limit of ${Math.round(maxDuration / 60)} minutes.`,
              413,
              'DURATION_TOO_LONG'
            )
          );
        }

        const rawFormats = Array.isArray(info.formats) ? info.formats : [];
        const targetHeights = [
          { label: '144p', min: 100, max: 180 },
          { label: '360p', min: 300, max: 400 },
          { label: '480p', min: 420, max: 540 },
          { label: '720p', min: 650, max: 800 },
          { label: '1080p', min: 950, max: 1200 },
          { label: '4K', min: 1900, max: 2400 },
        ];

        const bestAudio = rawFormats
          .filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
          .sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
        const bestAudioSize = bestAudio
          ? bestAudio.filesize || bestAudio.filesize_approx || estimateSize(bestAudio.abr || bestAudio.tbr, duration) || 0
          : 0;

        const videoFormats = [];
        for (const ext of ['mp4', 'webm']) {
          for (const target of targetHeights) {
            const matches = rawFormats.filter((f) => {
              const hasVideo = f.vcodec && f.vcodec !== 'none';
              const w = f.width || 0;
              const h = f.height || 0;
              // Use short edge so portrait videos (e.g. 720x1280 Reels/Shorts) map to 720p, 360x640 to 360p, etc.
              const shortEdge = w && h ? Math.min(w, h) : h || w;
              return hasVideo && shortEdge >= target.min && shortEdge <= target.max;
            });

            if (matches.length === 0) continue;

            const preferred =
              matches.find((f) => f.ext === ext) ||
              matches.sort((a, b) => (b.tbr || 0) - (a.tbr || 0))[0];

            let size =
              preferred.filesize ||
              preferred.filesize_approx ||
              estimateSize(preferred.tbr, duration);

            if (size && (!preferred.acodec || preferred.acodec === 'none')) {
              size += bestAudioSize;
            }

            videoFormats.push({
              formatId: preferred.format_id,
              quality: target.label,
              height: preferred.height || target.max,
              ext,
              filesize: size || null,
              filesizeFormatted: formatFileSize(size),
            });
          }
        }

        // Fallback if a platform returns video streams without standard dimensions
        if (videoFormats.length === 0) {
          const fallbackVideos = rawFormats.filter(
            (f) =>
              (f.vcodec && f.vcodec !== 'none') ||
              (f.ext === 'mp4' && f.acodec !== 'none')
          );
          if (fallbackVideos.length > 0) {
            const best = fallbackVideos.sort((a, b) => (b.height || b.tbr || 0) - (a.height || a.tbr || 0))[0];
            const size = best.filesize || best.filesize_approx || estimateSize(best.tbr, duration);
            videoFormats.push({
              formatId: best.format_id,
              quality: '720p',
              height: best.height || 720,
              ext: 'mp4',
              filesize: size || null,
              filesizeFormatted: formatFileSize(size),
            });
          }
        }

        const audioFormats = [];
        for (const ext of ['mp3', 'm4a', 'wav']) {
          for (const kbps of [128, 192, 320]) {
            const effectiveKbps = ext === 'wav' ? 1411 : kbps;
            const estBytes = estimateSize(effectiveKbps, duration);
            audioFormats.push({
              formatId: bestAudio?.format_id || 'bestaudio',
              quality: `${kbps}kbps`,
              bitrate: kbps,
              ext,
              filesize: estBytes,
              filesizeFormatted: formatFileSize(estBytes),
            });
          }
        }

        const result = {
          id: info.id || String(Date.now()),
          title: info.title || 'Untitled Media',
          thumbnail: info.thumbnail || null,
          duration,
          durationFormatted: formatDuration(duration),
          uploader: info.uploader || info.channel || 'Unknown Creator',
          platform: detectPlatform(url, info.extractor_key || info.extractor || ''),
          webpageUrl: info.webpage_url || url,
          formats: {
            video: videoFormats,
            audio: audioFormats,
          },
        };

        setCachedInfo(url, result);
        resolve(result);
      } catch {
        reject(new MediaError('Failed to parse media metadata from source.', 502, 'PARSE_ERROR'));
      }
    });
  });
}

function parseProgressLine(line) {
  const progressMatch = line.match(
    /\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?[\d.]+\w+)?(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?/i
  );
  if (progressMatch) {
    return {
      progress: Math.min(100, parseFloat(progressMatch[1])),
      speed: progressMatch[2] || '',
      eta: progressMatch[3] || '',
    };
  }
  return null;
}

function formatSectionTime(totalSeconds) {
  const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Start a yt-dlp download process and report progress via `onProgress`.
 */
function downloadMedia({ url, type, quality, format, startTime, endTime, outputTemplate, onProgress, onComplete, onError }) {
  const maxFileSizeMb = parseInt(process.env.MAX_FILE_SIZE_MB, 10) || 500;
  const args = [
    '--newline',
    '--no-playlist',
    '--no-warnings',
    '--socket-timeout',
    '20',
    '--retries',
    '3',
    '--max-filesize',
    `${maxFileSizeMb}M`,
    '-o',
    outputTemplate,
  ];

  if (FFMPEG_BIN) {
    args.push('--ffmpeg-location', FFMPEG_BIN);
  }

  if (
    Number.isFinite(startTime) &&
    Number.isFinite(endTime) &&
    startTime >= 0 &&
    endTime > startTime
  ) {
    args.push(
      '--download-sections',
      `*${formatSectionTime(startTime)}-${formatSectionTime(endTime)}`,
      '--force-keyframes-at-cuts'
    );
  }

  if (type === 'audio') {
    const audioFormat = ['mp3', 'm4a', 'wav'].includes(format) ? format : 'mp3';
    const bitrateNum = parseInt(String(quality).replace(/\D/g, ''), 10) || 192;
    args.push('-x', '--audio-format', audioFormat);
    if (audioFormat !== 'wav') {
      args.push('--audio-quality', `${bitrateNum}K`);
    }
  } else {
    const heightMap = {
      '144p': 144,
      '360p': 360,
      '480p': 480,
      '720p': 720,
      '1080p': 1080,
      '4K': 2160,
    };
    const maxHeight = heightMap[quality] || 1080;
    const videoExt = ['mp4', 'webm'].includes(format) ? format : 'mp4';

    args.push(
      '-f',
      `bestvideo[height<=${maxHeight}]+bestaudio/bestvideo[width<=${maxHeight}]+bestaudio/best[height<=${maxHeight}]/best[width<=${maxHeight}]/best`,
      '--merge-output-format',
      videoExt
    );
  }

  args.push(...getPlatformArgs(url), url);

  const proc = spawn(YTDLP_BIN, args, { windowsHide: true });
  let stderr = '';
  let detectedFilePath = null;

  proc.stdout.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;

      const parsed = parseProgressLine(line);
      if (parsed) {
        onProgress({
          status: 'downloading',
          progress: parsed.progress,
          speed: parsed.speed,
          eta: parsed.eta,
        });
      }

      if (
        line.includes('[ExtractAudio]') ||
        line.includes('[Merger]') ||
        line.includes('[ffmpeg]') ||
        line.includes('[VideoConvertor]')
      ) {
        onProgress({
          status: 'converting',
          progress: 99,
          speed: '',
          eta: '00:00',
        });
      }

      const destMatch = line.match(/\[(?:download|ExtractAudio|Merger)\]\s+Destination:\s+(.+)$/);
      if (destMatch) {
        detectedFilePath = destMatch[1].trim();
      }
      const mergeMatch = line.match(/Merging formats into "(.+)"/);
      if (mergeMatch) {
        detectedFilePath = mergeMatch[1].trim();
      }
    }
  });

  proc.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  proc.on('error', (err) => {
    if (err.code === 'ENOENT') {
      return onError(new MediaError('yt-dlp is not installed on the server.', 503, 'DEPENDENCY_MISSING'));
    }
    onError(new MediaError(`Download process failed: ${err.message}`, 500, 'EXEC_ERROR'));
  });

  proc.on('close', (code, signal) => {
    if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      return;
    }
    if (code !== 0) {
      return onError(classifyYtDlpError(stderr));
    }

    if (!detectedFilePath || !fs.existsSync(detectedFilePath)) {
      const dir = path.dirname(outputTemplate);
      const prefix = path.basename(outputTemplate).split('.')[0];
      try {
        const files = fs.readdirSync(dir);
        const match = files.find((f) => f.startsWith(prefix) && !f.endsWith('.part') && !f.endsWith('.ytdl'));
        if (match) {
          detectedFilePath = path.join(dir, match);
        }
      } catch {
        // Ignore directory read errors
      }
    }

    if (!detectedFilePath || !fs.existsSync(detectedFilePath)) {
      return onError(new MediaError('Downloaded file could not be located on server.', 500, 'FILE_MISSING'));
    }

    onComplete(detectedFilePath);
  });

  return proc;
}

function cancelDownloadProcess(proc) {
  if (!proc || proc.killed) return false;
  try {
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (!proc.killed) {
        proc.kill('SIGKILL');
      }
    }, 2000).unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  MediaError,
  getVideoInfo,
  downloadMedia,
  cancelDownloadProcess,
  detectPlatform,
  checkDependencies,
};
