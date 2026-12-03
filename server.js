import express from 'express';
import cors from 'cors';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env variables natively
try {
  process.loadEnvFile();
  console.log('📄 Variables de entorno cargadas correctamente desde .env');
} catch (e) {
  if (e.code !== 'ENOENT') {
    console.warn('⚠️ Advertencia leyendo .env:', e.message);
  }
}

// Configuration
const HOST = process.env.HOST || '127.0.0.1';
const PORT = parseInt(process.env.PORT, 10) || 23458;
const AUTH_TOKEN = (process.env.AUTH_TOKEN || '').trim();
const DOWNLOADS_DIR = path.resolve(__dirname, process.env.DOWNLOADS_DIR || 'downloads');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DEBUG = process.env.DEBUG === 'true' || process.env.DEBUG === '1';
const DEBUG_LEVEL = (process.env.DEBUG_LEVEL || 'verbose').toLowerCase();
const PLAYER_CLIENTS = process.env.YTDLP_PLAYER_CLIENTS || 'android,ios,web';
const TWITTER_API = (process.env.YTDLP_TWITTER_API || '').trim();
const COOKIES_BROWSER = process.env.YTDLP_COOKIES_BROWSER || null;
const COOKIE_FILE = process.env.YTDLP_COOKIE_FILE || null;
const YTDLP_PATH = process.env.YTDLP_PATH || null;

// File Retention TTL (10 minutes default)
const FILE_TTL_MINUTES = parseInt(process.env.FILE_TTL_MINUTES, 10) || 10;
const FILE_TTL_MS = FILE_TTL_MINUTES * 60 * 1000;

// Ensure downloads folder exists
if (!fs.existsSync(DOWNLOADS_DIR)) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

// -------------------------------------------------------------
// Debug Logger & In-Memory Ring Buffer
// -------------------------------------------------------------
const MAX_LOGS = 250;
const debugLogs = [];

function addLog(level, tag, message, details = null) {
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 23);
  const logEntry = {
    id: crypto.randomUUID(),
    timestamp,
    level,
    tag,
    message,
    details
  };

  debugLogs.push(logEntry);
  if (debugLogs.length > MAX_LOGS) {
    debugLogs.shift();
  }

  // Console output
  const levelBadge = {
    debug: '\x1b[36m[DEBUG]\x1b[0m',
    info: '\x1b[32m[INFO]\x1b[0m',
    warn: '\x1b[33m[WARN]\x1b[0m',
    error: '\x1b[31m[ERROR]\x1b[0m'
  }[level] || `[${level.toUpperCase()}]`;

  const tagBadge = `\x1b[35m[${tag}]\x1b[0m`;

  if (level === 'debug') {
    if (DEBUG) {
      console.log(`${timestamp} ${levelBadge} ${tagBadge} ${message}`);
      if (details) console.log('   ↳ Details:', details);
    }
  } else {
    console.log(`${timestamp} ${levelBadge} ${tagBadge} ${message}`);
    if (details) console.log('   ↳ Details:', details);
  }
}

const logger = {
  debug: (tag, msg, details) => addLog('debug', tag, msg, details),
  info: (tag, msg, details) => addLog('info', tag, msg, details),
  warn: (tag, msg, details) => addLog('warn', tag, msg, details),
  error: (tag, msg, details) => addLog('error', tag, msg, details)
};

// Express App
const app = express();

function isAllowedOrigin(origin, reqHost = '') {
  if (!origin) return true; // Non-browser clients (curl, chrome.downloads, etc.)
  if (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('brave-extension://') ||
    origin.startsWith('moz-extension://') ||
    /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)
  ) {
    return true;
  }
  if (reqHost) {
    try {
      return new URL(origin).host === reqHost;
    } catch {
      return false;
    }
  }
  return false;
}

function isAuthorizedRequest(req) {
  if (!AUTH_TOKEN) return true;
  const authHeader = req.get('authorization') || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const candidate = bearer || queryToken;
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(AUTH_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.use((req, res, next) => {
  if (req.get('Access-Control-Request-Private-Network')) {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  const origin = req.get('origin');
  if (origin && !isAllowedOrigin(origin, req.get('host'))) {
    logger.warn('CORS', `Origen bloqueado (${req.method} ${req.path}): ${origin}`);
    return res.status(403).json({ error: 'Origen no permitido.' });
  }
  next();
});

app.use(cors((req, callback) => {
  const origin = req.get('origin');
  callback(null, {
    origin: isAllowedOrigin(origin, req.get('host')),
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  });
}));
app.use(express.json());

// Static Remote Web Dashboard (served before AUTH_TOKEN API guard)
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR));
}

// Request logger middleware (when DEBUG is true)
app.use((req, res, next) => {
  if (DEBUG && !req.path.startsWith('/api/progress') && req.path !== '/api/debug/logs') {
    logger.debug('HTTP', `${req.method} ${req.url}`);
  }
  next();
});

// In-memory store for download jobs and cache
const jobs = new Map();
const infoCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function sanitizeFileName(name) {
  return (name || 'download')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .trim()
    .slice(0, 180);
}

function formatDuration(seconds) {
  if (!seconds || isNaN(seconds)) return '0:00';
  const sec = Math.floor(seconds);
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const remSec = sec % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${remSec.toString().padStart(2, '0')}`;
  }
  return `${mins}:${remSec.toString().padStart(2, '0')}`;
}

const ALLOWED_TYPES = new Set(['video', 'audio']);
const ALLOWED_VIDEO_FORMATS = new Set(['mp4', 'webm', 'mkv']);
const ALLOWED_AUDIO_FORMATS = new Set(['mp3', 'm4a', 'wav', 'flac', 'opus']);
const ALLOWED_AUDIO_BITRATES = new Set(['320k', '256k', '192k', '128k', '64k', '320', '256', '192', '128', '64']);
const TERMINAL_JOB_STATUSES = new Set(['ready', 'error', 'cancelled', 'expired']);
const MAX_JOBS_HISTORY = 50;

function resolveYtdlpCommand() {
  if (YTDLP_PATH && fs.existsSync(YTDLP_PATH)) {
    return YTDLP_PATH;
  }
  if (process.platform === 'win32') {
    const localExe = path.join(__dirname, 'yt-dlp.exe');
    if (fs.existsSync(localExe)) {
      return localExe;
    }
  }
  return 'yt-dlp';
}

function isYouTubeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return /^(https?:\/\/)?((www|music|m)\.)?(youtube\.com\/(watch\?|shorts\/|embed\/|live\/)|youtu\.be\/)/i.test(rawUrl.trim());
}

function isInstagramUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return /^(https?:\/\/)?((www)\.)?(instagram\.com\/(p|reel|reels|stories)\/|instagr\.am\/)/i.test(rawUrl.trim());
}

function isFacebookUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return /^(https?:\/\/)?((www|m|web)\.)?(facebook\.com\/(watch|reel|reels|share|.*videos?|video\.php)|fb\.watch\/)/i.test(rawUrl.trim());
}

function isTikTokUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return /^(https?:\/\/)?((www|m)\.)?(tiktok\.com\/(@[\w.-]+\/(video|photo)\/\d+|t\/[\w-]+)|v[mt]\.tiktok\.com\/[\w-]+)/i.test(rawUrl.trim());
}

function isTwitterXUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return /^(https?:\/\/)?((www|mobile)\.)?((x|twitter)\.com\/([\w.]+\/status\/\d+|i\/(status|broadcasts)\/[\w-]+)|t\.co\/[\w-]+)/i.test(rawUrl.trim());
}

function isValidVideoUrl(rawUrl) {
  return (
    isYouTubeUrl(rawUrl) ||
    isInstagramUrl(rawUrl) ||
    isFacebookUrl(rawUrl) ||
    isTikTokUrl(rawUrl) ||
    isTwitterXUrl(rawUrl)
  );
}

// Build standard yt-dlp arguments with anti-403 configuration
function buildBaseYtdlpArgs(targetUrl = '') {
  const args = [
    '--js-runtimes', 'node',
    '--no-warnings',
    '--user-agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
  ];

  if (isYouTubeUrl(targetUrl)) {
    args.push('--extractor-args', `youtube:player_client=${PLAYER_CLIENTS}`);
  } else if (isTwitterXUrl(targetUrl) && TWITTER_API) {
    args.push('--extractor-args', `twitter:api=${TWITTER_API}`);
  }

  if (COOKIE_FILE && fs.existsSync(COOKIE_FILE)) {
    args.push('--cookies', COOKIE_FILE);
    logger.debug('CONFIG', `Usando archivo de cookies: ${COOKIE_FILE}`);
  } else if (COOKIES_BROWSER) {
    args.push('--cookies-from-browser', COOKIES_BROWSER);
    logger.debug('CONFIG', `Usando cookies de navegador: ${COOKIES_BROWSER}`);
  }

  return args;
}

function serializeJobState(job) {
  return {
    jobId: job.id,
    title: job.title,
    status: job.status,
    percent: job.percent,
    speed: job.speed,
    eta: job.eta,
    stageMessage: job.stageMessage,
    downloadUrl: job.status === 'ready' ? `/api/download/${job.id}/file` : null,
    fileName: job.fileName,
    error: job.error || null,
    debugMode: DEBUG
  };
}

// Broadcast job update to all connected SSE clients
function notifyJobListeners(job) {
  if (!job.listeners || job.listeners.size === 0) return;
  const payload = JSON.stringify(serializeJobState(job));

  for (const res of job.listeners) {
    try {
      res.write(`data: ${payload}\n\n`);
      if (TERMINAL_JOB_STATUSES.has(job.status)) {
        res.end();
      }
    } catch {
      job.listeners.delete(res);
    }
  }
}

// -------------------------------------------------------------
// Auto-cleanup & TTL Manager (10 minutes retention)
// -------------------------------------------------------------
function scheduleJobCleanup(job) {
  if (job.cleanupTimer) clearTimeout(job.cleanupTimer);

  job.cleanupTimer = setTimeout(() => {
    deleteJobFile(job, `Tiempo de vida (${FILE_TTL_MINUTES} min) cumplido`);
  }, FILE_TTL_MS);
}

function deleteJobFile(job, reason = 'Expirado') {
  try {
    if (job.filePath && fs.existsSync(job.filePath)) {
      const fileName = path.basename(job.filePath);
      fs.unlinkSync(job.filePath);
      logger.info('CLEANUP', `[Job ${job.id.slice(0, 8)}] Archivo eliminado (${reason}): "${fileName}"`);
    }
  } catch (err) {
    logger.error('CLEANUP', `Error al eliminar archivo del trabajo ${job.id}:`, err.message);
  } finally {
    job.status = 'expired';
    job.filePath = null;
    job.stageMessage = `Archivo expirado tras ${FILE_TTL_MINUTES} minutos.`;
    notifyJobListeners(job);
  }
}

// Periodic sweeper for orphaned/expired files (> 10 min) and in-memory cache/jobs pruning
function runStorageSweeper() {
  try {
    const now = Date.now();

    // Purge expired metadata cache entries
    for (const [key, entry] of infoCache.entries()) {
      if (now - entry.timestamp >= CACHE_TTL_MS) {
        infoCache.delete(key);
      }
    }

    // Prune old terminal jobs to avoid unbounded memory growth
    if (jobs.size > MAX_JOBS_HISTORY) {
      const terminalOldestFirst = Array.from(jobs.values())
        .filter(j => TERMINAL_JOB_STATUSES.has(j.status) && j.listeners.size === 0)
        .sort((a, b) => a.createdAt - b.createdAt);

      while (jobs.size > MAX_JOBS_HISTORY && terminalOldestFirst.length > 0) {
        const oldest = terminalOldestFirst.shift();
        if (oldest.cleanupTimer) clearTimeout(oldest.cleanupTimer);
        jobs.delete(oldest.id);
      }
    }

    if (!fs.existsSync(DOWNLOADS_DIR)) return;
    const files = fs.readdirSync(DOWNLOADS_DIR);

    for (const file of files) {
      if (file.startsWith('.')) continue; // ignore .gitkeep
      const fullPath = path.join(DOWNLOADS_DIR, file);
      try {
        const stats = fs.statSync(fullPath);
        if (stats.isFile() && (now - stats.mtimeMs) > FILE_TTL_MS) {
          fs.unlinkSync(fullPath);
          logger.info('SWEEPER', `Archivo expirado (> ${FILE_TTL_MINUTES}m) eliminado: "${file}"`);

          const jobIdPrefix = file.split('.')[0];
          const matchedJob = jobs.get(jobIdPrefix);
          if (matchedJob && matchedJob.status === 'ready') {
            matchedJob.status = 'expired';
            matchedJob.filePath = null;
            matchedJob.stageMessage = `Archivo expirado tras ${FILE_TTL_MINUTES} minutos.`;
            notifyJobListeners(matchedJob);
          }
        }
      } catch {
        // file may have been unlinked concurrently
      }
    }
  } catch (err) {
    logger.error('SWEEPER', 'Error durante la limpieza periódica:', err.message);
  }
}

// Run sweeper on startup and periodically every 60 seconds
runStorageSweeper();
setInterval(runStorageSweeper, 60 * 1000);

// -------------------------------------------------------------
// 1. Health check & system diagnostics + Optional Auth Guard
// -------------------------------------------------------------
app.get('/api/health', (req, res) => {
  const authorized = isAuthorizedRequest(req);
  if (AUTH_TOKEN && !authorized) {
    return res.json({
      status: 'ok',
      version: '1.0.0',
      authRequired: true,
      timestamp: new Date().toISOString()
    });
  }

  res.json({
    status: 'ok',
    version: '1.0.0',
    authRequired: Boolean(AUTH_TOKEN),
    debugMode: DEBUG,
    debugLevel: DEBUG_LEVEL,
    playerClients: PLAYER_CLIENTS,
    fileTtlMinutes: FILE_TTL_MINUTES,
    timestamp: new Date().toISOString(),
    downloadsCount: fs.existsSync(DOWNLOADS_DIR) ? fs.readdirSync(DOWNLOADS_DIR).length : 0,
    activeJobs: Array.from(jobs.values()).filter(j => ['queued', 'downloading', 'converting'].includes(j.status)).length
  });
});

app.use('/api', (req, res, next) => {
  if (!isAuthorizedRequest(req)) {
    return res.status(401).json({ error: 'Token de acceso requerido o inválido.' });
  }
  next();
});

app.get('/api/auth/verify', (req, res) => {
  res.json({ ok: true, authRequired: Boolean(AUTH_TOKEN) });
});

// -------------------------------------------------------------
// 2. Debug Logs Endpoint (Used by Extension & Developer)
// -------------------------------------------------------------
app.get('/api/debug/logs', (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 50;
  res.json({
    debug: DEBUG,
    level: DEBUG_LEVEL,
    playerClients: PLAYER_CLIENTS,
    count: debugLogs.length,
    logs: debugLogs.slice(-limit)
  });
});

app.post('/api/debug/clear', (req, res) => {
  debugLogs.length = 0;
  logger.info('DEBUG', 'Buffer de registros de depuración limpiado.');
  res.json({ success: true });
});

// -------------------------------------------------------------
// 3. Fetch video metadata & available formats
// -------------------------------------------------------------
app.get('/api/info', async (req, res) => {
  const rawUrl = req.query.url;
  if (!rawUrl || typeof rawUrl !== 'string') {
    return res.status(400).json({ error: 'Falta el parámetro "url".' });
  }

  const videoUrl = rawUrl.trim();
  if (!isValidVideoUrl(videoUrl)) {
    return res.status(400).json({ error: 'URL no válida. Debe ser un enlace válido de YouTube, TikTok, X (Twitter), Instagram o Facebook.' });
  }

  logger.info('INFO', `Consultando metadatos para: ${videoUrl}`);

  // Check cache
  const cached = infoCache.get(videoUrl);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    logger.info('CACHE', `Metadatos servidos desde caché: "${cached.data.title}"`);
    return res.json(cached.data);
  }

  try {
    const ytdlpCmd = resolveYtdlpCommand();
    const runInfoProbe = (extraArgs = []) => new Promise((resolve, reject) => {
      const probeArgs = [
        ...buildBaseYtdlpArgs(videoUrl),
        ...extraArgs,
        '--dump-single-json',
        '--no-playlist',
        videoUrl
      ];
      logger.debug('YTDLP', `Ejecutando: ${ytdlpCmd} ${probeArgs.join(' ')}`);
      const cp = spawn(ytdlpCmd, probeArgs);
      let out = '';
      let err = '';
      cp.stdout.on('data', (d) => { out += d.toString(); });
      cp.stderr.on('data', (d) => { err += d.toString(); });
      cp.on('error', (spawnErr) => reject(spawnErr));
      cp.on('close', (code) => resolve({ code, stdoutData: out, stderrData: err }));
    });

    let { code, stdoutData, stderrData } = await runInfoProbe();
    const shouldRetryTwitterSyndication =
      code !== 0 &&
      isTwitterXUrl(videoUrl) &&
      TWITTER_API !== 'syndication' &&
      /guest token|429|Failed to parse JSON|querying API/i.test(stderrData);

    if (shouldRetryTwitterSyndication) {
      logger.warn('YTDLP', `Reintentando info de X con API syndication para: ${videoUrl}`);
      ({ code, stdoutData, stderrData } = await runInfoProbe(['--extractor-args', 'twitter:api=syndication']));
    }

    if (code !== 0) {
      logger.error('YTDLP', `Error extrayendo información (código ${code})`, stderrData);
      let userMessage = 'No se pudo obtener información del video.';
      if (stderrData.includes('403: Forbidden')) {
        userMessage = 'La plataforma bloqueó la solicitud (HTTP 403 Forbidden). Los clientes alternativos o cookies se activarán al descargar.';
      } else if (
        stderrData.includes('Sign in to confirm') ||
        stderrData.includes('Log in to Facebook') ||
        stderrData.includes('Could not authenticate') ||
        stderrData.includes('NSFW') ||
        stderrData.includes('age-restricted')
      ) {
        userMessage = 'El video requiere inicio de sesión o verificación de edad. Configura cookies en .env (YTDLP_COOKIES_BROWSER o YTDLP_COOKIE_FILE).';
      } else if (stderrData.includes('Unable to extract webpage video data') || stderrData.includes('Your IP')) {
        userMessage = 'TikTok bloqueó o limitó temporalmente la extracción desde esta IP. Intenta con cookies en .env.';
      }

      return res.status(500).json({
        error: userMessage,
        details: stderrData.slice(-400)
      });
    }

    try {
      const raw = JSON.parse(stdoutData);

      const formats = raw.formats || [];
      const heights = new Set();
      for (const f of formats) {
        if (!f.vcodec || f.vcodec === 'none') continue;
        if (f.height) {
          heights.add(Number(f.height));
        } else if (f.resolution && /^\d+x(\d+)$/.test(f.resolution)) {
          heights.add(Number(f.resolution.split('x')[1]));
        } else if (f.format_note) {
          const noteMatch = f.format_note.match(/(\d{3,4})p/i);
          if (noteMatch) heights.add(Number(noteMatch[1]));
        }
      }

      const standardHeights = [2160, 1440, 1080, 720, 480, 360, 240, 144];
      let availableHeights = standardHeights.filter(h => heights.has(h));
      if (availableHeights.length === 0 && heights.size > 0) {
        availableHeights.push(...Array.from(heights).sort((a, b) => b - a));
      }

      // Fallback para Facebook si los formatos no declaran height pero indican hd/sd
      if (availableHeights.length === 0 && isFacebookUrl(videoUrl)) {
        const hasHd = formats.some(f => (f.format_note && f.format_note.toLowerCase().includes('hd')) || (f.format_id && f.format_id.includes('hd')));
        const hasSd = formats.some(f => (f.format_note && f.format_note.toLowerCase().includes('sd')) || (f.format_id && f.format_id.includes('sd')));
        if (hasHd) availableHeights.push(720);
        if (hasSd) availableHeights.push(480);
      }

      const videoQualities = [
        { id: 'best', label: 'Mejor disponible (Auto)' },
        ...availableHeights.map(h => ({
          id: `${h}p`,
          label: h >= 2160 ? `${h}p (4K UHD)` : h >= 1440 ? `${h}p (2K QHD)` : h >= 1080 ? `${h}p (Full HD)` : h >= 720 ? `${h}p (HD)` : `${h}p (SD)`
        }))
      ];

      const audioQualities = [
        { id: '320k', label: '320 kbps (Máxima fidelidad)' },
        { id: '256k', label: '256 kbps (Muy alta)' },
        { id: '192k', label: '192 kbps (Estándar recomendada)' },
        { id: '128k', label: '128 kbps (Ligero)' },
        { id: '64k', label: '64 kbps (Voz / Podcasts)' }
      ];

      const audioFormats = [
        { id: 'mp3', label: 'MP3 (Universal, más compatible)' },
        { id: 'm4a', label: 'M4A (Excelente calidad AAC)' },
        { id: 'wav', label: 'WAV (Sin compresión)' },
        { id: 'flac', label: 'FLAC (Lossless / Audiofilo)' },
        { id: 'opus', label: 'OPUS (Máxima eficiencia)' }
      ];

      const videoFormats = [
        { id: 'mp4', label: 'MP4 (Universal H.264 / AAC)' },
        { id: 'webm', label: 'WEBM (VP9 / Opus)' },
        { id: 'mkv', label: 'MKV (Matroska alta calidad)' }
      ];

      const defaultTitle = isFacebookUrl(videoUrl)
        ? `Facebook Video ${raw.id || ''}`
        : isInstagramUrl(videoUrl)
          ? `Instagram Reel ${raw.id || ''}`
          : isTikTokUrl(videoUrl)
            ? `TikTok Video ${raw.id || ''}`
            : isTwitterXUrl(videoUrl)
              ? `Post de X ${raw.id || ''}`
              : 'Video de YouTube';
      const defaultUploader = isFacebookUrl(videoUrl)
        ? 'Facebook'
        : isInstagramUrl(videoUrl)
          ? 'Instagram'
          : isTikTokUrl(videoUrl)
            ? (raw.creator || raw.uploader || 'TikTok')
            : isTwitterXUrl(videoUrl)
              ? (raw.uploader_id ? `@${raw.uploader_id}` : 'X (Twitter)')
              : 'Desconocido';
      const defaultThumb = raw.thumbnail || (raw.thumbnails && raw.thumbnails.length > 0 ? raw.thumbnails[raw.thumbnails.length - 1].url : '') || (isYouTubeUrl(videoUrl) ? `https://i.ytimg.com/vi/${raw.id}/hqdefault.jpg` : '');

      const responseData = {
        id: raw.id,
        title: raw.title || defaultTitle,
        uploader: raw.uploader || raw.channel || defaultUploader,
        channelUrl: raw.channel_url || raw.uploader_url || '',
        duration: raw.duration || 0,
        durationFormatted: formatDuration(raw.duration),
        thumbnail: defaultThumb,
        viewCount: raw.view_count || 0,
        videoQualities,
        videoFormats,
        audioQualities,
        audioFormats,
        url: videoUrl
      };

      infoCache.set(videoUrl, { timestamp: Date.now(), data: responseData });
      logger.info('INFO', `Metadatos obtenidos exitosamente: "${responseData.title}"`);
      res.json(responseData);
    } catch (err) {
      logger.error('JSON', 'Error procesando JSON de yt-dlp', err.message);
      res.status(500).json({ error: 'Error procesando respuesta del video.' });
    }
  } catch (error) {
    logger.error('SERVER', 'Error en endpoint /api/info', error.message);
    res.status(500).json({ error: error.message });
  }
});

// -------------------------------------------------------------
// 4. Initiate video or audio download
// -------------------------------------------------------------
app.post('/api/download', (req, res) => {
  const { url, type = 'video', format, quality = 'best', title } = req.body || {};

  if (!url || typeof url !== 'string' || !isValidVideoUrl(url)) {
    return res.status(400).json({ error: 'URL no válida.' });
  }

  const normalizedType = String(type).toLowerCase();
  if (!ALLOWED_TYPES.has(normalizedType)) {
    return res.status(400).json({ error: 'Tipo de descarga no válido (usa "video" o "audio").' });
  }

  const isAudio = normalizedType === 'audio';
  const targetExt = String(format || (isAudio ? 'mp3' : 'mp4')).toLowerCase();
  const allowedFormats = isAudio ? ALLOWED_AUDIO_FORMATS : ALLOWED_VIDEO_FORMATS;
  if (!allowedFormats.has(targetExt)) {
    return res.status(400).json({ error: `Formato "${targetExt}" no soportado para ${normalizedType}.` });
  }

  const normalizedQuality = String(quality || (isAudio ? '192k' : 'best')).trim();
  if (isAudio && !ALLOWED_AUDIO_BITRATES.has(normalizedQuality.toLowerCase())) {
    return res.status(400).json({ error: `Bitrate "${normalizedQuality}" no soportado.` });
  }

  const cleanUrl = url.trim();
  const jobId = crypto.randomUUID();
  const safeTitle = sanitizeFileName(title || 'video');
  const outTemplate = path.join(DOWNLOADS_DIR, `${jobId}.%(ext)s`);

  // Build command arguments
  const args = [
    ...buildBaseYtdlpArgs(cleanUrl),
    '--newline',
    '--progress-template', 'PROGRESS:%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.status)s|%(progress.total_bytes_estimate_str)s',
    '--no-playlist'
  ];

  if (!title) {
    args.push('--no-simulate', '--print', 'before_dl:META_TITLE:%(title)s');
  }

  if (isAudio) {
    // Robust audio format specification that works across all YouTube clients
    args.push('-f', 'ba/b');
    args.push('-x');
    args.push('--audio-format', targetExt);
    const audioBitrate = normalizedQuality.replace(/k$/i, '') + 'K';
    args.push('--audio-quality', audioBitrate);
  } else {
    // Video format specification
    let formatFilter = 'bestvideo+bestaudio/best';
    if (normalizedQuality && normalizedQuality !== 'best' && normalizedQuality !== 'Mejor disponible') {
      const height = normalizedQuality.replace(/\D/g, '');
      if (height) {
        formatFilter = `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best[height<=${height}]`;
      }
    }
    args.push('-f', formatFilter);
    args.push('--merge-output-format', targetExt);
  }

  args.push('-o', outTemplate);
  args.push(cleanUrl);

  logger.info('DOWNLOAD', `[Job ${jobId}] Iniciando descarga de ${normalizedType.toUpperCase()}`, {
    format: targetExt,
    quality: normalizedQuality,
    url: cleanUrl,
    title: safeTitle
  });

  if (DEBUG) {
    logger.debug('COMMAND', `yt-dlp ${args.map(a => a.includes(' ') ? `"${a}"` : a).join(' ')}`);
  }

  // Job state object
  const job = {
    id: jobId,
    url: cleanUrl,
    type: normalizedType,
    format: targetExt,
    quality: normalizedQuality,
    title: title || 'Descargando video...',
    fileName: `${safeTitle}.${targetExt}`,
    status: 'queued',
    percent: 0,
    speed: '--',
    eta: '--',
    stageMessage: 'Iniciando conexión con el servidor multimedia...',
    filePath: null,
    fileSize: null,
    error: null,
    createdAt: Date.now(),
    listeners: new Set(),
    childProcess: null
  };

  jobs.set(jobId, job);

  // Spawn yt-dlp (with automatic X/Twitter syndication fallback on guest-token/API errors)
  const startTime = Date.now();
  const ytdlpCmd = resolveYtdlpCommand();

  function runDownloadProcess(spawnArgs, isSyndicationRetry = false) {
    const cp = spawn(ytdlpCmd, spawnArgs);
    job.childProcess = cp;

    cp.on('error', (err) => {
      job.childProcess = null;
      if (job.status === 'cancelled') return;
      job.status = 'error';
      job.error = `No se pudo iniciar yt-dlp (${err.message}).`;
      job.stageMessage = 'Error ejecutando yt-dlp';
      logger.error('FAILURE', `[Job ${jobId}] Error al lanzar ${ytdlpCmd}:`, err.message);
      notifyJobListeners(job);
    });

    let stderrLog = '';

    cp.stdout.on('data', (chunk) => {
      const lines = chunk.toString().split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (DEBUG && DEBUG_LEVEL === 'verbose' && !trimmed.startsWith('PROGRESS:')) {
          logger.debug('YTDLP-OUT', `[Job ${jobId.slice(0, 8)}] ${trimmed}`);
        }

        if (trimmed.startsWith('META_TITLE:')) {
          const extractedTitle = trimmed.slice(11).trim();
          if (extractedTitle && extractedTitle !== 'NA') {
            job.title = extractedTitle;
            job.fileName = `${sanitizeFileName(extractedTitle)}.${targetExt}`;
            notifyJobListeners(job);
          }
        } else if (trimmed.startsWith('PROGRESS:')) {
          const parts = trimmed.slice(9).split('|');
          const pctRaw = parts[0]?.replace('%', '').trim();
          const speed = parts[1]?.trim() || '--';
          const eta = parts[2]?.trim() || '--';

          const percent = parseFloat(pctRaw);
          if (!isNaN(percent)) {
            job.percent = Math.min(100, Math.max(0, percent));
          }
          job.speed = speed !== 'Unknown B/s' ? speed : '--';
          job.eta = eta !== 'Unknown' ? eta : '--';
          job.status = 'downloading';
          job.stageMessage = isAudio
            ? `Descargando audio... ${job.percent.toFixed(1)}%`
            : `Descargando video... ${job.percent.toFixed(1)}%`;

          notifyJobListeners(job);
        } else if (trimmed.includes('[ExtractAudio]')) {
          job.status = 'converting';
          job.stageMessage = `Extrayendo y convirtiendo a ${targetExt.toUpperCase()} con FFmpeg...`;
          job.percent = 95;
          logger.info('CONVERT', `[Job ${jobId.slice(0, 8)}] Convirtiendo audio a ${targetExt.toUpperCase()}`);
          notifyJobListeners(job);
        } else if (trimmed.includes('[Merger]')) {
          job.status = 'converting';
          job.stageMessage = 'Uniendo pistas de video y audio con FFmpeg...';
          job.percent = 95;
          logger.info('CONVERT', `[Job ${jobId.slice(0, 8)}] Uniendo audio y video en contenedor ${targetExt.toUpperCase()}`);
          notifyJobListeners(job);
        } else if (trimmed.includes('[VideoConvertor]')) {
          job.status = 'converting';
          job.stageMessage = `Convirtiendo video a ${targetExt.toUpperCase()}...`;
          notifyJobListeners(job);
        }
      }
    });

    cp.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrLog += text;
      if (DEBUG) {
        logger.debug('YTDLP-ERR', `[Job ${jobId.slice(0, 8)}] ${text.trim()}`);
      }
    });

    cp.on('close', (code) => {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      job.childProcess = null;

      if (code === 0) {
        const files = fs.readdirSync(DOWNLOADS_DIR);
        const matched = files.find(f => f.startsWith(jobId));

        if (matched) {
          job.filePath = path.join(DOWNLOADS_DIR, matched);
          const stats = fs.statSync(job.filePath);
          job.fileSize = (stats.size / (1024 * 1024)).toFixed(2) + ' MB';
        }

        job.status = 'ready';
        job.percent = 100;
        job.completedAt = Date.now();
        job.expiresAt = Date.now() + FILE_TTL_MS;
        job.stageMessage = '¡Descarga y conversión completadas con éxito!';
        logger.info('SUCCESS', `[Job ${jobId}] Finalizado en ${elapsed}s -> ${job.fileName} (${job.fileSize}) [Expira en ${FILE_TTL_MINUTES} min]`);
        scheduleJobCleanup(job);
        notifyJobListeners(job);
        return;
      }

      if (job.status === 'cancelled') {
        notifyJobListeners(job);
        return;
      }

      const canRetrySyndication =
        !isSyndicationRetry &&
        isTwitterXUrl(cleanUrl) &&
        TWITTER_API !== 'syndication' &&
        /guest token|429|Failed to parse JSON|querying API/i.test(stderrLog);

      if (canRetrySyndication) {
        logger.warn('DOWNLOAD', `[Job ${jobId}] Reintentando descarga de X usando twitter:api=syndication`);
        job.stageMessage = 'Reintentando con API alternativa de X...';
        notifyJobListeners(job);
        runDownloadProcess(['--extractor-args', 'twitter:api=syndication', ...args], true);
        return;
      }

      job.status = 'error';

      let friendlyError = 'Error durante la descarga.';
      if (stderrLog.includes('HTTP Error 403: Forbidden')) {
        friendlyError = 'Error 403 (Forbidden): La plataforma bloqueó la petición. Los clientes alternativos ya fueron configurados en .env.';
      } else if (
        stderrLog.includes('Sign in to confirm') ||
        stderrLog.includes('Could not authenticate') ||
        stderrLog.includes('NSFW') ||
        stderrLog.includes('age-restricted')
      ) {
        friendlyError = 'Este video requiere autenticación o verificación de edad. Activa YTDLP_COOKIES_BROWSER en .env.';
      } else if (isAudio && isTwitterXUrl(cleanUrl) && stderrLog.includes('Requested format is not available')) {
        friendlyError = 'Este clip o GIF de X no contiene pista de audio para extraer.';
      } else if (stderrLog.includes('Unable to extract webpage video data') || stderrLog.includes('Your IP')) {
        friendlyError = 'TikTok bloqueó o limitó temporalmente la descarga desde esta IP. Prueba configurar cookies en .env.';
      } else {
        friendlyError = stderrLog.split('\n').filter(l => l.includes('ERROR:')).pop() || 'Error procesando la descarga.';
      }

      job.error = friendlyError;
      job.stageMessage = 'Error en la descarga';
      logger.error('FAILURE', `[Job ${jobId}] Falló tras ${elapsed}s (código ${code})`, friendlyError);
      notifyJobListeners(job);
    });
  }

  runDownloadProcess(args, false);

  res.status(202).json({
    jobId,
    status: 'queued',
    title: job.title,
    format: targetExt,
    quality: normalizedQuality,
    debug: DEBUG
  });
});

// -------------------------------------------------------------
// 5. Server-Sent Events (SSE) for real-time progress & Job Status
// -------------------------------------------------------------
app.get('/api/job/:jobId', (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: 'Trabajo no encontrado.' });
  }
  res.json(serializeJobState(job));
});

app.get('/api/progress/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) {
    return res.status(404).json({ error: 'Trabajo no encontrado.' });
  }

  const reqOrigin = req.get('origin');
  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  };
  if (reqOrigin && isAllowedOrigin(reqOrigin, req.get('host'))) {
    headers['Access-Control-Allow-Origin'] = reqOrigin;
    headers['Vary'] = 'Origin';
  }

  res.writeHead(200, headers);
  res.write('\n');

  // Immediately send initial state
  res.write(`data: ${JSON.stringify(serializeJobState(job))}\n\n`);

  if (TERMINAL_JOB_STATUSES.has(job.status)) {
    res.end();
    return;
  }

  job.listeners.add(res);

  // Keep SSE connection alive during long FFmpeg conversions (< 30s MV3 SW idle timeout)
  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(heartbeat);
      job.listeners.delete(res);
    }
  }, 10000);

  req.on('close', () => {
    clearInterval(heartbeat);
    job.listeners.delete(res);
  });
});

// -------------------------------------------------------------
// 6. Download the converted/processed file
// -------------------------------------------------------------
app.get('/api/download/:jobId/file', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) {
    return res.status(404).send('Trabajo no encontrado.');
  }

  if (job.status === 'expired') {
    return res.status(410).send(`El archivo ha expirado tras ${FILE_TTL_MINUTES} minutos y fue eliminado del servidor para liberar espacio.`);
  }

  if (!job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(404).send('Archivo no encontrado o ya eliminado.');
  }

  const downloadName = job.fileName || `media-${jobId}.${job.format}`;
  logger.info('DELIVERY', `Enviando archivo "${downloadName}" al cliente`);

  res.download(job.filePath, downloadName, (err) => {
    if (err && !res.headersSent) {
      logger.error('DELIVERY', 'Error transmitiendo archivo:', err.message);
      res.status(500).send('Error al descargar el archivo.');
    }
  });
});

// -------------------------------------------------------------
// 7. Cancel a download job
// -------------------------------------------------------------
app.post('/api/cancel/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) {
    return res.status(404).json({ error: 'Trabajo no encontrado.' });
  }

  if (job.cleanupTimer) {
    clearTimeout(job.cleanupTimer);
  }

  if (job.childProcess) {
    job.status = 'cancelled';
    job.stageMessage = 'Descarga cancelada por el usuario.';
    logger.warn('CANCEL', `Cancelando trabajo [Job ${jobId}]`);
    try {
      job.childProcess.kill('SIGTERM');
    } catch (e) {
      logger.error('CANCEL', 'Error matando proceso:', e.message);
    }
  }

  // Delete partial file if exists
  if (job.filePath && fs.existsSync(job.filePath)) {
    try { fs.unlinkSync(job.filePath); } catch {}
  }

  notifyJobListeners(job);
  res.json({ success: true, message: 'Descarga cancelada.' });
});

// -------------------------------------------------------------
// 8. Recent downloads history
// -------------------------------------------------------------
app.get('/api/history', (req, res) => {
  const list = Array.from(jobs.values())
    .map(j => ({
      id: j.id,
      title: j.title,
      type: j.type,
      format: j.format,
      quality: j.quality,
      status: j.status,
      percent: j.percent,
      speed: j.speed,
      eta: j.eta,
      stageMessage: j.stageMessage,
      error: j.error || null,
      url: j.url,
      fileSize: j.status === 'expired' ? `Expirado (>${FILE_TTL_MINUTES}m)` : j.fileSize,
      fileName: j.fileName,
      createdAt: j.createdAt,
      completedAt: j.completedAt || null,
      expiresAt: j.expiresAt || null,
      downloadUrl: (j.status === 'ready' && j.filePath && fs.existsSync(j.filePath)) ? `/api/download/${j.id}/file` : null
    }))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 15);

  res.json(list);
});

// -------------------------------------------------------------
// Start server (dual-stack loopback 127.0.0.1 + ::1 by default)
// -------------------------------------------------------------
const server = http.createServer(app);
server.listen({ port: PORT, host: HOST }, () => {
  console.log(`\n======================================================`);
  console.log(`🚀 YouTube Downloader Backend`);
  console.log(`👉 Escuchando en: http://${HOST}:${PORT} (y http://localhost:${PORT})`);
  console.log(`🌐 Dashboard remoto: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}/`);
  console.log(`🔒 Auth Token: ${AUTH_TOKEN ? '\x1b[32mACTIVADO\x1b[0m' : '\x1b[33mDESACTIVADO\x1b[0m'}`);
  console.log(`📁 Carpeta de descargas: ${DOWNLOADS_DIR}`);
  console.log(`⏱️  Retención de archivos (TTL): \x1b[33m${FILE_TTL_MINUTES} minutos\x1b[0m`);
  console.log(`🛠️  Modo de Depuración (DEBUG): ${DEBUG ? '\x1b[32mACTIVADO (verbose)\x1b[0m' : '\x1b[33mDESACTIVADO\x1b[0m'}`);
  console.log(`🌐 Clientes YouTube anti-403: \x1b[36m${PLAYER_CLIENTS}\x1b[0m`);
  console.log(`======================================================\n`);
  logger.info('SERVER', `Servidor iniciado con éxito en ${HOST}:${PORT} (TTL: ${FILE_TTL_MINUTES}m)`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n❌ Error: El puerto ${PORT} ya está siendo utilizado.`);
    console.error(`💡 Si el servicio del sistema (systemd) ya está corriendo en segundo plano,`);
    console.error(`   no es necesario ejecutar "npm start" manualmente.`);
    console.error(`   Para gestionar el servicio: systemctl --user status yt-downloader\n`);
  } else {
    console.error('Error al iniciar el servidor:', err);
  }
  process.exit(1);
});

// Also bind IPv6 loopback (::1) when using default 127.0.0.1 so `localhost` works in IPv6-first browsers
if (HOST === '127.0.0.1') {
  const ipv6Server = http.createServer(app);
  ipv6Server.listen({ port: PORT, host: '::1', ipv6Only: true }, () => {
    logger.debug('SERVER', `Listener IPv6 loopback activo en [::1]:${PORT}`);
  });
  ipv6Server.on('error', (err) => {
    if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EADDRINUSE'].includes(err.code)) {
      logger.warn('SERVER', `No se pudo iniciar listener IPv6 loopback: ${err.message}`);
    }
  });
}
