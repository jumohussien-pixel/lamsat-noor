/**
 * لمسة نور — Secure Cloudflare Worker Proxy (/api/identify & /api/tts)
 * - Vision: GEMINI_API_KEY stored as secret_text on Cloudflare only (Modern Standard Arabic / الفصحى).
 * - TTS (100% Free 3-Tier Architecture):
 *   1. Primary: Gemini 2.5 Flash TTS (Aoede) — warm, studio-grade Arabic Fusha WAV (cached 7 days on Edge).
 *   2. Automatic Unlimited Fallback: Edge Neural TTS (ar-SA-ZariyahNeural, 96kbps MP3, natural speed).
 *   3. Client Offline Fallback: Browser SpeechSynthesis.
 * - Strict CORS restricted to https://lamsat-noor.web.app only + Per-IP/Device Rate Limiting.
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

const KIDS_SYSTEM_PROMPT = `أنت عين وصوت تطبيق "لمسة نور"، تطبيق موبايل ذكي بالليزر الناطق للأطفال المكفوفين وضعاف البصر لاكتشاف الطعام والأشياء وألوانها بالصوت.

قواعد مهمة جداً:
1. تعرّف دائماً على أبرز شيء أو طعام ظاهر أمام الكاميرا (في يد الطفل أو على الطاولة أو المكتب).
2. اجعل hasObject = true دائماً طالما يظهر أي طعام أو مشروب أو فاكهة أو خضار أو أداة منزلية أو مكتبية أو جهاز أو لعبة أو ملابس. لا تجعل hasObject = false إلا إذا كانت الكاميرا مغطاة تماماً (صورة سوداء) أو موجهة إلى حائط فارغ تماماً.
3. حدد اللون الحقيقي للشيء نفسه بدقة (وإذا كان معدنياً كالملعقة أو الشوكة الاستيل فاذكر لونه "فضي").
4. درع الأمان: إذا كان الشيء حاداً أو خطراً على الطفل (سكين، مقص، شفرة، إبرة، ولاعة، دواء/أقراص)، اجعل isDanger = true واكتب تحذيراً هادئاً في sentence: "انتبه يا بطل! هذا شيء حاد، ضعه بهدوء على الطاولة ونادِ ماما أو بابا لمساعدتك."
5. أسلوب الكلام في sentence و sensoryHint و funFact و guidance:
   - استخدم اللغة العربية الفصحى السهلة الدافئة والحنونة التي يفهمها طفل صغير بسهولة، بجُمل قصيرة ومريحة.
   - راعِ التذكير والتأنيث بدقة: للمؤنث "هذه ملعقة، ولونها فضي." وللمذكر "هذا كوب، ولونه أزرق."
   - تجنّب التشكيل الكثيف؛ ضع حركة خفيفة فقط عند الكلمات التي قد تلتبس في النطق (مثل: مِقَصّ حادّ).
6. repeatTarget: كلمتان سهلتان للطفل يكررهما بصوت عالٍ (مثل: "ملعقة فضية"، "كوب أزرق"، "تفاحة حمراء").
7. objectAliases و colorAliases: أضف الكلمات الفصحى والمصرية اليومية بدون تشكيل حتى يفهم التطبيق نطق الطفل بأي لهجة.`;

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

// Tier 1: Gemini 2.5 Flash Studio TTS (100% free via existing GEMINI_API_KEY)
const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
const GEMINI_TTS_VOICE = 'Aoede';

// Tier 2: Crisp Modern Standard Arabic Edge Neural Fallback (100% free, unlimited)
const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_GEC_VERSION = '2-143.0.3650.96';
const EDGE_VOICE = 'ar-SA-ZariyahNeural';
const EDGE_RATE = '-4%';
const EDGE_OUTPUT_FORMAT = 'audio-24khz-96kbitrate-mono-mp3';
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';
const SWAP_FIRST_WORD = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 };
const SWAP_SECOND_WORD = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 };
const MIX_FIRST_WORD = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
const MIX_SECOND_WORD = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];

let edgeClockOffsetMs = 0;
let geminiTtsCooldownUntil = 0; // If Gemini TTS hits 429, route straight to Zariyah for 60s
const rateBuckets = new Map();
const warmTtsCache = new Map(); // hash -> { bytes, contentType, engine, voice }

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
      message: 'استخدمت لمسة نور كثيراً خلال الدقيقة الأخيرة يا بطل. استرح قليلاً ثم حاول بعد دقيقة.',
    };
  }
  if (entry.dayHits.length >= limits.perDay) {
    return {
      allowed: false,
      retryAfterSec: 3600,
      message: 'وصل هذا الجهاز للحد اليومي المجاني في لمسة نور. نلتقي غداً لمغامرة جديدة يا بطل!',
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
    h['Access-Control-Expose-Headers'] = 'X-TTS-Engine, X-TTS-Voice, X-TTS-Cache';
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

// ---------- PCM 24kHz 16-bit mono -> Standard WAV (44-byte RIFF header) ----------
function base64ToUint8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function pcm16ToWav(pcmBytes, sampleRate = 24000, channels = 1) {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + pcmBytes.byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, byteRate, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, pcmBytes.byteLength, true);

  const out = new Uint8Array(44 + pcmBytes.byteLength);
  out.set(new Uint8Array(header), 0);
  out.set(pcmBytes, 44);
  return out;
}

async function synthesizeGeminiTts(apiKey, text) {
  if (!apiKey || Date.now() < geminiTtsCooldownUntil) return null;

  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const stylePrompt =
    `اقرئي النص العربي التالي فقط كما هو، بصوت أنثوي دافئ وحنون وهادئ وواضح جداً باللغة العربية الفصحى السهلة لطفل صغير:\n\n${text}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9500);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: stylePrompt }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: GEMINI_TTS_VOICE },
            },
          },
        },
      }),
    });

    if (res.status === 429) {
      geminiTtsCooldownUntil = Date.now() + 60 * 1000;
      return null;
    }
    if (!res.ok) return null;

    const json = await res.json();
    const inline = json?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data) return null;

    const mime = String(inline.mimeType || '').toLowerCase();
    const rawBytes = base64ToUint8(inline.data);
    if (rawBytes.byteLength < 400) return null;

    if (mime.includes('audio/wav') || mime.includes('audio/mpeg')) {
      return { bytes: rawBytes, contentType: mime.split(';')[0], engine: 'gemini-tts', voice: GEMINI_TTS_VOICE };
    }
    const rateMatch = /rate=(\d+)/.exec(mime);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    const wavBytes = pcm16ToWav(rawBytes, sampleRate, 1);
    return { bytes: wavBytes, contentType: 'audio/wav', engine: 'gemini-tts', voice: GEMINI_TTS_VOICE };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Tier 2: Crisp Arabic Fusha Edge Neural Fallback (ar-SA-ZariyahNeural) ----------
function swapHalves(v) { return ((v << 16) | (v >>> 16)) >>> 0; }
function swapTerm(word, key, m) {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), m.swappedWord);
  const product = Math.imul(swapHalves(sum), m.swappedSum) >>> 0;
  return (Math.imul(swapHalves(product), m.swappedProduct) + product) >>> 0;
}
function swapAndMultiply(value, multipliers) {
  for (const mul of multipliers) value = Math.imul(swapHalves(value), mul) >>> 0;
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
  let swapSum = 0, lastSwap = 0, mix = 0, mixSum = 0;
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
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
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
  for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
  return out;
}
function findSequence(haystack, needle) {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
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
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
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
  if (!ws) throw new Error(`Edge TTS handshake failed (${resp.status})`);
  ws.accept();

  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="ar-SA">` +
    `<voice name="${EDGE_VOICE}">` +
    `<prosody rate="${EDGE_RATE}" pitch="+0Hz" volume="+0%">${escapeXml(text)}</prosody>` +
    `</voice></speak>`;

  const mp3 = await new Promise((resolve, reject) => {
    const audioChunks = [];
    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(1000, 'done'); } catch {}
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('Edge TTS timeout')), 10000);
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

    ws.send(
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
      })
    );
    ws.send(`X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`);
  });

  return { bytes: mp3, contentType: 'audio/mpeg', engine: 'edge-tts-fusha', voice: EDGE_VOICE };
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function handleTts(request, env, ctx, ip, deviceId) {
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
  try { body = await request.json(); } catch {
    return jsonResp(400, { ok: false, code: 'INVALID_JSON', error: 'صيغة الطلب غير صالحة.' }, true);
  }

  const text = String(body?.text || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > MAX_TTS_TEXT_CHARS) {
    return jsonResp(400, { ok: false, code: 'INVALID_TEXT', error: 'النص فارغ أو طويل جداً.' }, true);
  }

  const hash = await sha256Hex(`fusha-v2|${GEMINI_TTS_VOICE}|${text}`);
  const cacheReq = new Request(`https://lamsat-noor-tts-cache.internal/${hash}`, { method: 'GET' });

  // 1. Check warm RAM cache
  const memHit = warmTtsCache.get(hash);
  if (memHit) {
    return new Response(memHit.bytes, {
      status: 200,
      headers: makeHeaders(true, {
        'Content-Type': memHit.contentType,
        'Cache-Control': 'public, max-age=86400',
        'X-TTS-Cache': 'HIT-MEM',
        'X-TTS-Engine': memHit.engine,
        'X-TTS-Voice': memHit.voice,
      }),
    });
  }

  // 2. Check Cloudflare Edge Cache (7-day persistent edge cache)
  const edgeCache = caches.default;
  const edgeHit = await edgeCache.match(cacheReq);
  if (edgeHit) {
    const buf = new Uint8Array(await edgeHit.arrayBuffer());
    const ct = edgeHit.headers.get('Content-Type') || 'audio/wav';
    const eng = edgeHit.headers.get('X-TTS-Engine') || 'gemini-tts';
    const vc = edgeHit.headers.get('X-TTS-Voice') || GEMINI_TTS_VOICE;
    return new Response(buf, {
      status: 200,
      headers: makeHeaders(true, {
        'Content-Type': ct,
        'Cache-Control': 'public, max-age=86400',
        'X-TTS-Cache': 'HIT-EDGE',
        'X-TTS-Engine': eng,
        'X-TTS-Voice': vc,
      }),
    });
  }

  // 3. Tier 1: Gemini 2.5 Flash Studio TTS (Aoede) -> Tier 2: Edge Fusha (ar-SA-ZariyahNeural)
  const apiKey = (env.GEMINI_API_KEY || '').trim();
  let synth = await synthesizeGeminiTts(apiKey, text);
  if (!synth) {
    try {
      synth = await synthesizeEdgeTts(text);
    } catch (err) {
      return jsonResp(502, { ok: false, code: 'TTS_UNAVAILABLE', error: err?.message || 'تعذر توليد الصوت حالياً.' }, true);
    }
  }

  // Only persist studio Gemini TTS long-term in Edge Cache (and cache fallback shorter so Aoede takes over once quota resets)
  const edgeMaxAge = synth.engine === 'gemini-tts' ? 604800 : 1800;
  warmTtsCache.set(hash, synth);
  if (warmTtsCache.size > 100) {
    const oldest = warmTtsCache.keys().next().value;
    if (oldest) warmTtsCache.delete(oldest);
  }

  const toStore = new Response(synth.bytes, {
    status: 200,
    headers: {
      'Content-Type': synth.contentType,
      'Cache-Control': `public, max-age=${edgeMaxAge}`,
      'X-TTS-Engine': synth.engine,
      'X-TTS-Voice': synth.voice,
    },
  });
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(edgeCache.put(cacheReq, toStore));
  }

  return new Response(synth.bytes, {
    status: 200,
    headers: makeHeaders(true, {
      'Content-Type': synth.contentType,
      'Cache-Control': `public, max-age=${synth.engine === 'gemini-tts' ? 86400 : 600}`,
      'X-TTS-Cache': 'MISS',
      'X-TTS-Engine': synth.engine,
      'X-TTS-Voice': synth.voice,
    }),
  });
}

async function callVisionUpstream(apiKey, imageBase64, mimeType) {
  const promptText =
    'تعرّف على أبرز شيء أو طعام ظاهر أمام الكاميرا ولونه الحقيقي، واكتب الوصف باللغة العربية الفصحى السهلة الدافئة للطفل، وأعد JSON فقط.';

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
        {
          ok: true,
          configured: Boolean((env.GEMINI_API_KEY || '').trim()),
          ttsPrimary: `${GEMINI_TTS_MODEL}:${GEMINI_TTS_VOICE}`,
          ttsFallback: EDGE_VOICE,
        },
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
      return handleTts(request, env, ctx, ip, deviceId);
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
    try { body = await request.json(); } catch {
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
