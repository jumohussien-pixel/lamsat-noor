import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { GeminiVisionServer } from './src/gemini-vision-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB max for camera snapshot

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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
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
  if (urlPath === '/api/config' && req.method === 'GET') {
    vision.reloadConfig();
    return sendJson(res, 200, vision.getStatus());
  }

  if (urlPath === '/api/config' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const status = vision.saveConfig({ apiKey: body.apiKey, model: body.model });
      return sendJson(res, 200, { ok: true, ...status });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (urlPath === '/api/identify' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const result = await vision.identifyImage({
        imageBase64: body.imageBase64,
        mimeType: body.mimeType || 'image/jpeg',
        mode: body.mode || 'kids',
      });
      return sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const statusCode =
        err.code === 'NO_API_KEY'
          ? 400
          : err.code === 'INVALID_API_KEY'
            ? 401
            : err.code === 'QUOTA_EXCEEDED'
              ? 429
              : 500;
      return sendJson(res, statusCode, {
        ok: false,
        code: err.code || 'VISION_ERROR',
        error: err.message || 'تعذر تحليل الصورة حالياً في لمسة نور.',
      });
    }
  }

  return sendJson(res, 404, { ok: false, error: 'Endpoint not found' });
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
  ]);
  const isBlocked =
    segments.some((seg) => seg.startsWith('.') || seg === 'node_modules' || seg === 'video_production') ||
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
          'Content-Type': contentType,
          'Content-Encoding': 'gzip',
          Vary: 'Accept-Encoding',
          'Cache-Control': 'no-cache',
        });
        res.end(zipped);
        return;
      }

      res.writeHead(200, {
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
