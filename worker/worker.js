/**
 * لمسة نور — Secure Cloudflare Worker Proxy (/api/identify & /api/tts)
 * - Vision: GEMINI_API_KEY stored as secret_text on Cloudflare only.
 * - TTS: Microsoft Edge Neural TTS (ar-EG-SalmaNeural) returning cached MP3.
 * - Strict CORS restricted to https://lamsat-noor.web.app only.
 * - Per-IP + per-device rate limiting protecting free-tier quotas.
 */

const ALLOWED_ORIGIN = 'https://lamsat-noor.web.app';
const MAX_IMAGE_BASE64_CHARS = 4 * 1024 * 1024;
const MAX_TTS_TEXT_CHARS = 400;
const MINUTE_WINDOW_MS = 60 * 1000;
const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;

const VISION_LIMITS = { perMin: 15, perDay: 120 };
const TTS_LIMITS = { perMin: 35, perDay: 350 };

const MODEL_CHAIN = [
  'gemini-3-flash-preview',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-flash-latest',
];

const KIDS_SYSTEM_PROMPT = `أنت عين وصوت تطبيق "لَمْسَة نُور"، تطبيق موبايل ذكي بالليزر الناطق للأطفال المكفوفين وضعاف البصر في مصر لاكتشاف الأكل والأشياء وألوانها بالصوت.

قواعد مهمة جداً:
1. تعرّف دائماً على أبرز حاجة أو أكل ظاهر قدام الكاميرا (في إيد الطفل أو على الترابيزة أو المكتب).
2. اجعل hasObject = true دائماً طالما يظهر أي أكل أو شرب أو فاكهة أو خضار أو أداة بيت أو مكتب أو جهاز أو لعبة أو هدوم. لا تجعل hasObject = false إلا لو الكاميرا مقفولة (صورة سودا) أو موجهة لحيطة فاضية تماماً.
3. حدد اللون الحقيقي للشيء نفسه بدقة (والمعدن زي المعلقة أو الشوكة الاستيل لونه "فِضِّي").
4. درع الأمان: لو الشيء حاد أو خطر على الطفل (سِكِّينَة، مَقَصّ، موس، إبرة، ولّاعة، دواء/برشام)، اجعل isDanger = true واكتب في sentence بالعامية المصرية الهادية: "خَلِّي بَالَك يَا بَطَل! دَه شِيء حَادّ، حُطُّه بِهُدُوء عَلَى التَّرَابِيزَة وَنَادِي مَامَا أَوْ بَابَا."
5. أسلوب الكلام في sentence و sensoryHint و funFact و guidance:
   - استخدم عامية مصرية بسيطة وحنونة تناسب طفل صغير، بجُمل قصيرة جداً وطبيعية.
   - حط تشكيل واضح على الكلمات اللي نطقها ممكن يتلخبط (مثل: دِي مَعْلَقَة، وِلُونْهَا فِضِّي / دَه كُوبْ، وِلُونُه أَزْرَق / دِي تُفَّاحَة، وِلُونْهَا أَحْمَر / سَنْدَوِتْش جِبْنَة).
   - راعي التذكير والتأنيث المصري: للمؤنث "دِي ... وِلُونْهَا ..." وللمذكر "دَه ... وِلُونُه ...".
6. repeatTarget: كلمتين سهلين للطفل يكررهم (مثل: "مَعْلَقَة فِضِّي"، "كُوبْ أَزْرَق"، "تُفَّاحَة حَمْرَا").
7. objectAliases و colorAliases: اكتب الكلمات بالمصري والفصحى من غير تشكيل عشان نطق الطفل يتفهم بسهولة.`;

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
    'hasObject', 'guidance', 'objectKey', 'objectName', 'category', 'colorKey', 'colorName',
    'colorHex', 'isDanger', 'sentence', 'repeatTarget', 'objectAliases', 'colorAliases', 'sensoryHint', 'funFact',
  ],
};

// Edge TTS constants (Sec-MS-GEC v2 protocol)
const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_GEC_VERSION = '2-143.0.3650.96';
const EDGE_VOICE = 'ar-EG-SalmaNeural';
const EDGE_RATE = '-12%';
const EDGE_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';
const SWAP_FIRST_WORD = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 };
const SWAP_SECOND_WORD = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 };
const MIX_FIRST_WORD = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
const MIX_SECOND_WORD = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];

let edgeClockOffsetMs = 0;

// In-memory rate limiter + warm TTS audio cache
const rateBuckets = new Map();
const warmTtsCache = new Map();

function checkRateLimit(key, limits) {
  const now = Date.now();
  let entry = rateBuckets.get(key);
  if (!entry) {
    entry = { minuteHits: [], dayHits: [] };
    rateBuckets.set(key, entry);
  }
  entry.minuteHits = entry.minuteHits.filter((ts) => now - ts < MINUTE_WINDOW_MS);
  entry.dayHits = entry.dayHits.filter((ts) => now - ts < DAY_WINDOW_MS);

  if (entry.minuteHits.length >= limits.perMin) {
    const retryAfterSec = Math.max(5, Math.ceil((MINUTE_WINDOW_MS - (now - entry.minuteHits[0])) / 1000));
    return {
      allowed: false,
      retryAfterSec,
      message: 'استخدمت لَمْسَة نُور كتير في الدقيقة اللي فاتت يا بطل. استريح شوية وجرّب بعد دقيقة.',
    };
  }
  if (entry.dayHits.length >= limits.perDay) {
    return {
      allowed: false,
      retryAfterSec: 3600,
      message: 'الجهاز ده وصل للحد اليومي المجاني في لَمْسَة نُور. نتقابل بكرة في مغامرة جديدة يا بطل!',
    };
  }
  entry.minuteHits.push(now);
  entry.dayHits.push(now);
  if (rateBuckets.size > 6000) {
    const oldest = rateBuckets.keys().next().value;
    if (oldest) rateBuckets.delete(oldest);
  }
  return { allowed: true };
}

function makeHeaders(originAllowed, extra = {}) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    Vary: 'Origin',
    ...extra,
  };
  if (originAllowed) {
    h['Access-Control-Allow-Origin'] = ALLOWED_ORIGIN;
    h['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type, X-Device-Id';
    h['Access-Control-Max-Age'] = '600';
  }
  return h;
}

function jsonResp(status, payload, originAllowed, extra = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: makeHeaders(originAllowed, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extra,
    }),
  });
}

function swapHalves(v) {
  return ((v << 16) | (v >>> 16)) >>> 0;
}

function swapTerm(word, key, m) {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), m.swappedWord);
  const product = Math.imul(swapHalves(sum), m.swappedSum) >>> 0;
  return (Math.imul(swapHalves(product), m.swappedProduct) + product) >>> 0;
}

function swapAndMultiply(value, multipliers) {
  for (const mul of multipliers) {
    value = Math.imul(swapHalves(value), mul) >>> 0;
  }
  return value;
}

function toUpperHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function cs64(message, digest) {
  const dv = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (dv.getUint32(0, true) | 1) >>> 0;
  const secondKey = (dv.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);
  let swapSum = 0;
  let lastSwap = 0;
  let mix = 0;
  let mixSum = 0;
  for (let offset = 0; offset < padded.length; offset += 8) {
    const w1 = words.getUint32(offset, true);
    const w2 = words.getUint32(offset + 4, true);
    const s1 = swapTerm(w1, firstKey, SWAP_FIRST_WORD);
    lastSwap = swapTerm(w2, secondKey, SWAP_SECOND_WORD);
    swapSum = (swapSum + s1 + lastSwap) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + w1, firstKey), MIX_FIRST_WORD);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + w2, secondKey), MIX_SECOND_WORD);
    mixSum = (mixSum + mix) >>> 0;
  }
  const out = new Uint8Array(8);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, lastSwap ^ mix, true);
  ov.setUint32(4, swapSum ^ mixSum, true);
  return out;
}

async function generateSecMsGec() {
  const ticks = Math.floor((Date.now() + edgeClockOffsetMs) / 1000) + 11644473600;
  const rounded = ticks - (ticks % 300);
  const windowsTicks = rounded * 10000000;
  const message = new TextEncoder().encode(`${EDGE_COPYRIGHT}${windowsTicks}${EDGE_TRUSTED_TOKEN}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', message));
  return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`;
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function randomHex(byteLen) {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function concatUint8(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function findSequence(haystack, needle) {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

const AUDIO_MARKER = new TextEncoder().encode('Path:audio\r\n');

async function synthesizeEdgeTts(text, retryClock = true) {
  const connId = randomHex(16);
  const requestId = randomHex(16);
  const gec = await generateSecMsGec();
  const wsHttpUrl =
    `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
    `?TrustedClientToken=${EDGE_TRUSTED_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${EDGE_GEC_VERSION}&ConnectionId=${connId}`;

  const resp = await fetch(wsHttpUrl, {
    headers: {
      Upgrade: 'websocket',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    },
  });

  if (resp.status === 403 && retryClock) {
    const serverDate = Date.parse(resp.headers.get('Date') || '');
    if (Number.isFinite(serverDate)) {
      edgeClockOffsetMs = serverDate - Date.now();
      return synthesizeEdgeTts(text, false);
    }
  }

  const ws = resp.webSocket;
  if (!ws) {
    throw new Error(`Edge TTS handshake failed (status ${resp.status})`);
  }
  ws.accept();

  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="ar-EG">` +
    `<voice name="${EDGE_VOICE}">` +
    `<prosody rate="${EDGE_RATE}" pitch="+2Hz" volume="+0%">${escapeXml(text)}</prosody>` +
    `</voice></speak>`;

  return new Promise((resolve, reject) => {
    const audioChunks = [];
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close(1000, 'done');
      } catch {
        // ignore
      }
      if (err) reject(err);
      else resolve(data);
    };

    const timer = setTimeout(() => finish(new Error('Edge TTS timeout')), 12000);

    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        if (event.data.includes('Path:turn.end')) {
          const merged = concatUint8(audioChunks);
          if (merged.byteLength < 100) finish(new Error('Empty TTS audio'));
          else finish(null, merged);
        }
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(event.data);
        const idx = findSequence(bytes, AUDIO_MARKER);
        if (idx !== -1) {
          const payload = bytes.subarray(idx + AUDIO_MARKER.length);
          if (payload.byteLength > 0) audioChunks.push(payload);
        }
      }
    });

    ws.addEventListener('error', () => finish(new Error('Edge TTS socket error')));
    ws.addEventListener('close', () => {
      if (!settled) {
        const merged = concatUint8(audioChunks);
        if (merged.byteLength >= 256) finish(null, merged);
        else finish(new Error('Edge TTS closed early'));
      }
    });

    const configMsg =
      `Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
      JSON.stringify({
        context: {
          synthesis: {
            audio: {
              metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
              outputFormat: EDGE_OUTPUT_FORMAT,
            },
          },
        },
      });

    const ssmlMsg =
      `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`;

    ws.send(configMsg);
    ws.send(ssmlMsg);
  });
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function handleTts(request, ctx, ip, deviceId) {
  const ipLimit = checkRateLimit(`tts:ip:${ip}`, TTS_LIMITS);
  if (!ipLimit.allowed) {
    return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: ipLimit.message }, true, {
      'Retry-After': String(ipLimit.retryAfterSec),
    });
  }
  if (deviceId) {
    const devLimit = checkRateLimit(`tts:dev:${deviceId}`, TTS_LIMITS);
    if (!devLimit.allowed) {
      return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: devLimit.message }, true, {
        'Retry-After': String(devLimit.retryAfterSec),
      });
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResp(400, { ok: false, code: 'INVALID_JSON', error: 'صيغة الطلب غير صالحة.' }, true);
  }

  const text = String(body?.text || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > MAX_TTS_TEXT_CHARS) {
    return jsonResp(400, { ok: false, code: 'INVALID_TEXT', error: 'النص فارغ أو طويل جداً.' }, true);
  }

  const hash = await sha256Hex(`${EDGE_VOICE}|${EDGE_RATE}|${text}`);
  const cacheUrl = `https://lamsat-noor-tts-cache.internal/${hash}.mp3`;
  const cacheReq = new Request(cacheUrl, { method: 'GET' });

  // 1. Check warm in-memory cache
  const memHit = warmTtsCache.get(hash);
  if (memHit) {
    return new Response(memHit, {
      status: 200,
      headers: makeHeaders(true, {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=86400',
        'X-TTS-Cache': 'HIT-MEM',
        'X-TTS-Voice': EDGE_VOICE,
      }),
    });
  }

  // 2. Check Cloudflare Edge Cache
  const edgeCache = caches.default;
  const edgeHit = await edgeCache.match(cacheReq);
  if (edgeHit) {
    const buf = new Uint8Array(await edgeHit.arrayBuffer());
    return new Response(buf, {
      status: 200,
      headers: makeHeaders(true, {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=86400',
        'X-TTS-Cache': 'HIT-EDGE',
        'X-TTS-Voice': EDGE_VOICE,
      }),
    });
  }

  // 3. Synthesize via Edge TTS
  try {
    const mp3 = await synthesizeEdgeTts(text);
    warmTtsCache.set(hash, mp3);
    if (warmTtsCache.size > 100) {
      const oldest = warmTtsCache.keys().next().value;
      if (oldest) warmTtsCache.delete(oldest);
    }

    const toStore = new Response(mp3, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=604800',
      },
    });
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(edgeCache.put(cacheReq, toStore));
    }

    return new Response(mp3, {
      status: 200,
      headers: makeHeaders(true, {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'public, max-age=86400',
        'X-TTS-Cache': 'MISS',
        'X-TTS-Voice': EDGE_VOICE,
      }),
    });
  } catch (err) {
    return jsonResp(502, { ok: false, code: 'TTS_UNAVAILABLE', error: err?.message || 'تعذر توليد الصوت حالياً.' }, true);
  }
}

async function callVisionUpstream(apiKey, imageBase64, mimeType) {
  const promptText =
    'تعرّف على أبرز حاجة أو أكل ظاهر قدام الكاميرا في الصورة ولونه الحقيقي، واكتب الوصف بالعامية المصرية البسيطة للطفل مع التشكيل المهم، وأعد JSON فقط.';

  for (const modelName of MODEL_CHAIN) {
    const endpoint =
      'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(modelName) +
      ':generateContent?key=' +
      encodeURIComponent(apiKey);
    const generationConfig = {
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.15,
    };
    if (modelName.startsWith('gemini-3')) generationConfig.thinkingConfig = { thinkingLevel: 'minimal' };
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
              parts: [{ inlineData: { mimeType, data: imageBase64 } }, { text: promptText }],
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
        if (parsed && typeof parsed === 'object') return parsed;
        continue;
      }
      if (upstream.status === 401 || upstream.status === 403) {
        const err = new Error('إعدادات الخادم تحتاج تحديث المفتاح.');
        err.code = 'SERVER_AUTH_ERROR';
        throw err;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const err = new Error('تعذر التعرف على الصورة حالياً، جرّب مرة أخرى.');
  err.code = 'UPSTREAM_UNAVAILABLE';
  throw err;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = (request.headers.get('Origin') || '').trim();
    const originAllowed = origin === ALLOWED_ORIGIN;

    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResp(
        200,
        { ok: true, configured: Boolean((env.GEMINI_API_KEY || '').trim()), tts: EDGE_VOICE },
        originAllowed
      );
    }

    if (url.pathname !== '/api/identify' && url.pathname !== '/api/tts') {
      return jsonResp(404, { ok: false, error: 'Not Found' }, originAllowed);
    }

    if (request.method === 'OPTIONS') {
      if (!originAllowed) return jsonResp(403, { ok: false, error: 'مصدر الطلب غير مسموح به.' }, false);
      return new Response(null, { status: 204, headers: makeHeaders(true) });
    }

    if (!originAllowed) {
      return jsonResp(403, { ok: false, error: 'مصدر الطلب غير مسموح به.' }, false);
    }

    if (request.method !== 'POST') {
      return jsonResp(405, { ok: false, error: 'طريقة الطلب غير مدعومة.' }, true);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown-ip';
    const rawDevId = (request.headers.get('X-Device-Id') || '').trim();
    const deviceId = /^[a-zA-Z0-9_-]{8,64}$/.test(rawDevId) ? rawDevId : '';

    if (url.pathname === '/api/tts') {
      return handleTts(request, ctx, ip, deviceId);
    }

    // /api/identify
    const ipLimit = checkRateLimit(`vis:ip:${ip}`, VISION_LIMITS);
    if (!ipLimit.allowed) {
      return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: ipLimit.message }, true, {
        'Retry-After': String(ipLimit.retryAfterSec),
      });
    }
    if (deviceId) {
      const devLimit = checkRateLimit(`vis:dev:${deviceId}`, VISION_LIMITS);
      if (!devLimit.allowed) {
        return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: devLimit.message }, true, {
          'Retry-After': String(devLimit.retryAfterSec),
        });
      }
    }

    const apiKey = (env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResp(
        503,
        { ok: false, code: 'SERVER_NOT_CONFIGURED', error: 'الخدمة قيد التجهيز حالياً. حاول مرة أخرى بعد قليل.' },
        true
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp(400, { ok: false, code: 'INVALID_JSON', error: 'صيغة البيانات المرسلة غير صالحة.' }, true);
    }

    const mimeType = body?.mimeType === 'image/png' || body?.mimeType === 'image/webp' ? body.mimeType : 'image/jpeg';
    const imageBase64 = String(body?.imageBase64 || '')
      .replace(/^data:image\/[a-zA-Z+]+;base64,/, '')
      .trim();
    if (!imageBase64 || imageBase64.length < 100 || imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
      return jsonResp(400, { ok: false, code: 'INVALID_IMAGE', error: 'الصورة المرسلة غير صالحة أو كبيرة جداً.' }, true);
    }

    try {
      const result = await callVisionUpstream(apiKey, imageBase64, mimeType);
      return jsonResp(200, { ok: true, result }, true);
    } catch (err) {
      const status = err?.code === 'SERVER_AUTH_ERROR' ? 503 : 502;
      return jsonResp(
        status,
        { ok: false, code: err?.code || 'VISION_ERROR', error: err?.message || 'تعذر تحليل الصورة حالياً في لمسة نور.' },
        true
      );
    }
  },
};
