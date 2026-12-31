import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { GeminiVisionServer } from './src/gemini-vision-server.mjs';

const localTtsCache = new Map();

async function synthesizeLocalEdgeTts(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (localTtsCache.has(clean)) return localTtsCache.get(clean);
  const tts = new MsEdgeTTS();
  await tts.setMetadata('ar-SA-ZariyahNeural', OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(clean, { rate: '-9%', pitch: '+0Hz', volume: '+0%' });
  const chunks = [];
  for await (const chunk of audioStream) chunks.push(chunk);
  tts.close();
  const buf = Buffer.concat(chunks);
  if (buf.length > 100) {
    localTtsCache.set(clean, buf);
    if (localTtsCache.size > 60) localTtsCache.delete(localTtsCache.keys().next().value);
  }
  return buf;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB max for camera snapshot
const ALLOWED_CORS_ORIGINS = new Set([
  'https://lamsat-noor.web.app',
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
]);

const MINUTE_WINDOW_MS = 60 * 1000;
const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_REQ_PER_MINUTE = 15;
const MAX_REQ_PER_DAY = 120;
const rateBuckets = new Map();

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()',
};

function checkRateLimit(bucketKey) {
  const now = Date.now();
  let entry = rateBuckets.get(bucketKey);
  if (!entry) {
    entry = { minuteHits: [], dayHits: [] };
    rateBuckets.set(bucketKey, entry);
  }
  entry.minuteHits = entry.minuteHits.filter((ts) => now - ts < MINUTE_WINDOW_MS);
  entry.dayHits = entry.dayHits.filter((ts) => now - ts < DAY_WINDOW_MS);

  if (entry.minuteHits.length >= MAX_REQ_PER_MINUTE) {
    const retryAfterSec = Math.max(5, Math.ceil((MINUTE_WINDOW_MS - (now - entry.minuteHits[0])) / 1000));
    return {
      allowed: false,
      retryAfterSec,
      message: 'استخدمت لمسة نور كثيراً خلال الدقيقة الأخيرة يا بطل. استرح قليلاً ثم جرّب بعد دقيقة.',
    };
  }
  if (entry.dayHits.length >= MAX_REQ_PER_DAY) {
    return {
      allowed: false,
      retryAfterSec: 3600,
      message: 'وصل هذا الجهاز للحد اليومي المجاني في لمسة نور. نلتقي غداً لمغامرة جديدة يا بطل!',
    };
  }
  entry.minuteHits.push(now);
  entry.dayHits.push(now);
  return { allowed: true };
}

const vision = new GeminiVisionServer(__dirname);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('حجم الصورة كبير جداً.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('صيغة البيانات المرسلة غير صالحة.'));
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, urlPath) {
  const origin = String(req.headers.origin || '').trim();
  const corsHeaders = { Vary: 'Origin' };
  const originAllowed = !origin || ALLOWED_CORS_ORIGINS.has(origin);

  if (origin && originAllowed) {
    corsHeaders['Access-Control-Allow-Origin'] = origin;
    corsHeaders['Access-Control-Allow-Methods'] = 'POST, GET, OPTIONS';
    corsHeaders['Access-Control-Allow-Headers'] = 'Content-Type, X-Device-Id';
  }

  if (req.method === 'OPTIONS') {
    if (!originAllowed) return sendJson(res, 403, { ok: false, error: 'مصدر الطلب غير مسموح به.' }, corsHeaders);
    res.writeHead(204, { ...SECURITY_HEADERS, ...corsHeaders });
    res.end();
    return;
  }

  if (!originAllowed) {
    return sendJson(res, 403, { ok: false, error: 'مصدر الطلب غير مسموح به.' }, corsHeaders);
  }

  if (urlPath === '/api/config' && req.method === 'GET') {
    vision.reloadConfig();
    return sendJson(res, 200, { configured: vision.getStatus().configured }, corsHeaders);
  }

  if (urlPath === '/api/tts' && req.method === 'POST') {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'local';
    const ipLimit = checkRateLimit(`tts:${ip}`);
    if (!ipLimit.allowed) {
      return sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', error: ipLimit.message }, { ...corsHeaders, 'Retry-After': String(ipLimit.retryAfterSec) });
    }
    try {
      const body = await readJsonBody(req);
      const text = String(body.text || '').replace(/\s+/g, ' ').trim();
      if (!text || text.length > 400) return sendJson(res, 400, { ok: false, error: 'النص غير صالح.' }, corsHeaders);
      const mp3 = await synthesizeLocalEdgeTts(text);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        ...corsHeaders,
        'Content-Type': 'audio/mpeg',
        'Content-Length': mp3.length,
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(mp3);
      return;
    } catch {
      return sendJson(res, 502, { ok: false, code: 'TTS_UNAVAILABLE', error: 'تعذر توليد الصوت حالياً.' }, corsHeaders);
    }
  }

  if (urlPath === '/api/identify' && req.method === 'POST') {
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'local';
    const rawDevId = String(req.headers['x-device-id'] || '').trim();
    const deviceId = /^[a-zA-Z0-9_-]{8,64}$/.test(rawDevId) ? rawDevId : '';

    const ipLimit = checkRateLimit(`ip:${ip}`);
    if (!ipLimit.allowed) {
      return sendJson(
        res,
        429,
        { ok: false, code: 'RATE_LIMITED', error: ipLimit.message },
        { ...corsHeaders, 'Retry-After': String(ipLimit.retryAfterSec) }
      );
    }
    if (deviceId) {
      const devLimit = checkRateLimit(`dev:${deviceId}`);
      if (!devLimit.allowed) {
        return sendJson(
          res,
          429,
          { ok: false, code: 'RATE_LIMITED', error: devLimit.message },
          { ...corsHeaders, 'Retry-After': String(devLimit.retryAfterSec) }
        );
      }
    }

    try {
      const body = await readJsonBody(req);
      const result = await vision.identifyImage({
        imageBase64: body.imageBase64,
        mimeType: body.mimeType || 'image/jpeg',
      });
      return sendJson(res, 200, { ok: true, result }, corsHeaders);
    } catch (err) {
      const statusCode =
        err.code === 'NO_API_KEY'
          ? 503
          : err.code === 'INVALID_API_KEY'
            ? 503
            : err.code === 'QUOTA_EXCEEDED'
              ? 429
              : 500;
      return sendJson(
        res,
        statusCode,
        {
          ok: false,
          code: err.code || 'VISION_ERROR',
          error: err.message || 'تعذر تحليل الصورة حالياً في لمسة نور.',
        },
        corsHeaders
      );
    }
  }

  return sendJson(res, 404, { ok: false, error: 'Endpoint not found' }, corsHeaders);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath.startsWith('/api/')) {
    return handleApi(req, res, urlPath);
  }

  // Never serve hidden dotfiles/directories (.env, .git, .firebase, etc.) or server internals
  const decodedPath = (() => {
    try {
      return decodeURIComponent(urlPath);
    } catch {
      return urlPath;
    }
  })();
  const segments = decodedPath.split(/[\\/]+/).filter(Boolean);
  const blockedRootFiles = new Set([
    'server.mjs',
    'package.json',
    'package-lock.json',
    'firebase.json',
    'README.md',
    'FIREBASE_DEPLOY_GUIDE.md',
    'AGENTS.md',
  ]);
  const isBlocked =
    segments.some(
      (seg) =>
        seg.startsWith('.') ||
        seg === 'node_modules' ||
        seg === 'video_production' ||
        seg === 'functions' ||
        seg === 'worker'
    ) ||
    (segments.length === 1 && blockedRootFiles.has(segments[0])) ||
    decodedPath.includes('gemini-vision-server.mjs');

  if (isBlocked) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  const safePath = path
    .normalize(decodedPath === '/' ? '/index.html' : decodedPath)
    .replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(__dirname, safePath);

  if (!filePath.startsWith(__dirname + path.sep) && filePath !== __dirname) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (statErr, stat) => {
    if (statErr || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const compressible = ['.html', '.css', '.js', '.mjs', '.json', '.webmanifest', '.svg'].includes(ext);
    const rangeHeader = req.headers.range;

    // Streamed delivery with HTTP Range support (video seeking, Safari, large files)
    if (ext === '.mp4' || rangeHeader || req.method === 'HEAD') {
      const baseHeaders = {
        ...SECURITY_HEADERS,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
      };

      if (req.method === 'HEAD') {
        res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
        res.end();
        return;
      }

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
        let start = match && match[1] !== '' ? Number(match[1]) : NaN;
        let end = match && match[2] !== '' ? Number(match[2]) : NaN;

        if (match && Number.isNaN(start) && !Number.isNaN(end)) {
          // Suffix range: last N bytes
          start = Math.max(0, stat.size - end);
          end = stat.size - 1;
        } else if (match && !Number.isNaN(start) && Number.isNaN(end)) {
          end = stat.size - 1;
        }

        if (!match || Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
          res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
          res.end();
          return;
        }

        end = Math.min(end, stat.size - 1);
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }

      res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      if (compressible && data.length > 512 && acceptEncoding.includes('gzip')) {
        const zipped = zlib.gzipSync(data, { level: 6 });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': contentType,
          'Content-Encoding': 'gzip',
          Vary: 'Accept-Encoding',
          'Cache-Control': 'no-cache',
        });
        res.end(zipped);
        return;
      }

      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': contentType,
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  const status = vision.getStatus();
  console.log(
    `لمسة نور (Lamsat Noor) running at http://localhost:${PORT} | API Key: ${
      status.configured ? 'Configured' : 'Not set yet'
    } | Model: ${status.model}`
  );
});
