/**
 * لمسة نور — Secure Backend Vision Proxy (/api/identify)
 * - Secret API key lives ONLY in Firebase Secret Manager (GEMINI_API_KEY).
 * - Strict CORS restricted to https://lamsat-noor.web.app only.
 * - Per-device + per-IP rate limiting to protect free-tier quota.
 * - Images are processed transiently in memory and NEVER stored or logged.
 */

import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';

const GEMINI_API_KEY = defineSecret('GEMINI_API_KEY');

const ALLOWED_ORIGIN = 'https://lamsat-noor.web.app';
const MAX_IMAGE_BASE64_CHARS = 4 * 1024 * 1024; // ~3 MB decoded image cap
const MINUTE_WINDOW_MS = 60 * 1000;
const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_REQ_PER_MINUTE = 15;
const MAX_REQ_PER_DAY = 120;

const MODEL_CHAIN = [
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
];

const KIDS_SYSTEM_PROMPT = `أنت عين تطبيق "لمسة نور"، وهو تطبيق موبايل ذكي بالليزر الناطق للأطفال المكفوفين وضعاف البصر لاكتشاف الطعام والأشياء وألوانها بالصوت.

قواعد مهمة جداً:
1. تعرّف دائماً على أبرز شيء أو طعام ظاهر أمام الكاميرا (سواء كان ممسوكاً باليد أو موضوعاً على الطاولة أو المكتب أمام الكاميرا).
2. اجعل hasObject = true دائماً طالما يظهر في الصورة أي طعام أو مشروب أو فاكهة أو خضار أو أداة منزلية أو مكتبية أو جهاز أو لعبة أو ملابس أو أثاث.
3. لا تجعل hasObject = false إلا إذا كانت الكاميرا مغطاة تماماً (صورة سوداء) أو موجهة إلى حائط فارغ تماماً بلا أي شيء.
4. حدد اللون الحقيقي للشيء نفسه بدقة (وإذا كان معدنياً كالملعقة أو الشوكة الاستيل فاذكر لونه "فضي").
5. درع الأمان: إذا كان الشيء حاداً أو خطراً على الطفل (سكين، مقص، شفرة، إبرة، ولاعة، دواء/أقراص)، اجعل isDanger = true واكتب تحذيراً هادئاً في sentence: "انتبه يا بطل! هذا شيء حاد، ضعه بهدوء على الطاولة فوراً ونادِ ماما أو بابا."
6. استخدم اللغة العربية الفصحى السهلة مع مراعاة التذكير والتأنيث.
7. في objectAliases و colorAliases أضف الكلمات الفصحى والمصرية اليومية التي قد ينطقها الطفل المصري.`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    hasObject: { type: 'BOOLEAN' },
    guidance: { type: 'STRING' },
    objectKey: { type: 'STRING' },
    objectName: { type: 'STRING' },
    category: { type: 'STRING' },
    colorKey: { type: 'STRING' },
    colorName: { type: 'STRING' },
    colorHex: { type: 'STRING' },
    isDanger: { type: 'BOOLEAN' },
    sentence: { type: 'STRING' },
    repeatTarget: { type: 'STRING' },
    objectAliases: { type: 'ARRAY', items: { type: 'STRING' } },
    colorAliases: { type: 'ARRAY', items: { type: 'STRING' } },
    sensoryHint: { type: 'STRING' },
    funFact: { type: 'STRING' },
  },
  required: [
    'hasObject',
    'guidance',
    'objectKey',
    'objectName',
    'category',
    'colorKey',
    'colorName',
    'colorHex',
    'isDanger',
    'sentence',
    'repeatTarget',
    'objectAliases',
    'colorAliases',
    'sensoryHint',
    'funFact',
  ],
};

// In-memory sliding-window rate limiter per device & per IP (resets cleanly per warm instance)
const rateBuckets = new Map();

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

  // Prevent unbounded memory growth
  if (rateBuckets.size > 5000) {
    const oldestKey = rateBuckets.keys().next().value;
    if (oldestKey) rateBuckets.delete(oldestKey);
  }

  return { allowed: true };
}

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || req.socket?.remoteAddress || 'unknown-ip';
}

function applySecurityAndCorsHeaders(req, res) {
  const origin = String(req.headers.origin || '').trim();
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');

  if (origin === ALLOWED_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Device-Id');
    res.setHeader('Access-Control-Max-Age', '600');
    return true;
  }

  // Allow same-origin Firebase Hosting rewrite requests where Origin header may be omitted
  if (!origin) {
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
    if (host === 'lamsat-noor.web.app') {
      return true;
    }
  }

  return false;
}

async function callVisionUpstream(apiKey, imageBase64, mimeType) {
  const promptText =
    'تعرّف على أبرز شيء أو طعام ظاهر أمام الكاميرا في هذه الصورة ولونه الحقيقي، وأعد JSON فقط.';

  for (const modelName of MODEL_CHAIN) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      modelName
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const generationConfig = {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.15,
    };
    if (modelName.startsWith('gemini-3')) {
      generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14000);

    try {
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: KIDS_SYSTEM_PROMPT }] },
          contents: [
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType, data: imageBase64 } },
                { text: promptText },
              ],
            },
          ],
          generationConfig,
        }),
      });

      if (upstream.ok) {
        const json = await upstream.json();
        const parts = json?.candidates?.[0]?.content?.parts || [];
        const rawText = parts
          .filter((p) => !p.thought && typeof p.text === 'string')
          .map((p) => p.text)
          .join('')
          .trim();

        if (!rawText) continue;
        const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
        continue;
      }

      if (upstream.status === 401 || upstream.status === 403) {
        const authErr = new Error('إعدادات الخادم تحتاج تحديث المفتاح.');
        authErr.code = 'SERVER_AUTH_ERROR';
        throw authErr;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const err = new Error('تعذر التعرف على الصورة حالياً، جرّب مرة أخرى.');
  err.code = 'UPSTREAM_UNAVAILABLE';
  throw err;
}

export const apiIdentify = onRequest(
  {
    region: 'us-central1',
    secrets: [GEMINI_API_KEY],
    timeoutSeconds: 30,
    memory: '256MiB',
    maxInstances: 10,
    cors: false,
  },
  async (req, res) => {
    const corsOk = applySecurityAndCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      if (!corsOk) {
        res.status(403).json({ ok: false, error: 'مصدر الطلب غير مسموح به.' });
        return;
      }
      res.status(204).send('');
      return;
    }

    if (!corsOk) {
      res.status(403).json({ ok: false, error: 'مصدر الطلب غير مسموح به.' });
      return;
    }

    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'طريقة الطلب غير مدعومة.' });
      return;
    }

    const ip = getClientIp(req);
    const rawDevId = String(req.headers['x-device-id'] || '').trim();
    const deviceId = /^[a-zA-Z0-9_-]{8,64}$/.test(rawDevId) ? rawDevId : '';

    const ipLimit = checkRateLimit(`ip:${ip}`);
    if (!ipLimit.allowed) {
      res.setHeader('Retry-After', String(ipLimit.retryAfterSec));
      res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: ipLimit.message });
      return;
    }

    if (deviceId) {
      const devLimit = checkRateLimit(`dev:${deviceId}`);
      if (!devLimit.allowed) {
        res.setHeader('Retry-After', String(devLimit.retryAfterSec));
        res.status(429).json({ ok: false, code: 'RATE_LIMITED', error: devLimit.message });
        return;
      }
    }

    const apiKey = (GEMINI_API_KEY.value() || '').trim();
    if (!apiKey) {
      res.status(503).json({
        ok: false,
        code: 'SERVER_NOT_CONFIGURED',
        error: 'الخدمة قيد التجهيز حالياً. حاول مرة أخرى بعد قليل.',
      });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const mimeType = body.mimeType === 'image/png' || body.mimeType === 'image/webp' ? body.mimeType : 'image/jpeg';
    const imageBase64 = String(body.imageBase64 || '')
      .replace(/^data:image\/[a-zA-Z+]+;base64,/, '')
      .trim();

    if (!imageBase64 || imageBase64.length < 100 || imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
      res.status(400).json({ ok: false, code: 'INVALID_IMAGE', error: 'الصورة المرسلة غير صالحة أو كبيرة جداً.' });
      return;
    }

    try {
      const result = await callVisionUpstream(apiKey, imageBase64, mimeType);
      res.status(200).json({ ok: true, result });
    } catch (err) {
      const status = err?.code === 'SERVER_AUTH_ERROR' ? 503 : 502;
      res.status(status).json({
        ok: false,
        code: err?.code || 'VISION_ERROR',
        error: err?.message || 'تعذر تحليل الصورة حالياً في لمسة نور.',
      });
    }
  }
);
