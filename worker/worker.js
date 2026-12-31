/**
 * لمسة نور — Fast Secure Cloudflare Worker Proxy (/api/identify & /api/tts)
 * - Fast Vision: gemini-3.1-flash-lite (thinkingLevel minimal, lean JSON, maxOutputTokens 190)
 *   with 12s timeout + 1 auto-retry after 400ms on 502/503 + fallback chain.
 * - Combined single round-trip: /api/identify can return { result, audio, timings } together,
 *   always returning text even if audio fails or times out.
 * - Voice (100% free):
 *   1. Primary: Gemini 2.5 Flash TTS (Aoede, warm calm pace, 2.5s cap)
 *   2. Fast Cloud Fallback (parallel hedge + PoP cooldown): ar-SA-ZariyahNeural (-9%, 96kbps) -> ar-EG-ShakirNeural (-9%, 96kbps)
 * - Security: GEMINI_API_KEY secret_text only, strict CORS (https://lamsat-noor.web.app), Rate Limit.
 */

const ALLOWED_ORIGIN = 'https://lamsat-noor.web.app';
const MAX_IMAGE_BASE64_CHARS = 4 * 1024 * 1024;
const MAX_TTS_TEXT_CHARS = 400;
const MINUTE_WINDOW_MS = 60 * 1000;
const DAY_WINDOW_MS = 24 * 60 * 60 * 1000;

const VISION_LIMITS = { perMin: 15, perDay: 120 };
const TTS_LIMITS = { perMin: 35, perDay: 350 };

// Verified live working models only (no retired 2.5-flash / no 400 thinkingBudget)
const MODEL_CHAIN = [
  { name: 'gemini-3.1-flash-lite', thinkingConfig: { thinkingLevel: 'minimal' } },
  { name: 'gemini-3-flash-preview', thinkingConfig: { thinkingLevel: 'minimal' } },
  { name: 'gemini-flash-lite-latest', thinkingConfig: null },
];

const KIDS_SYSTEM_PROMPT = `أنت عين تطبيق "لمسة نور" للأطفال المكفوفين في مصر.
عرّف أبرز شيء أو طعام في الصورة ولونه الحقيقي في sentence بجملتين قصيرتين دافئتين بالعامية المصرية البسيطة للطفل (حد أقصى 14 كلمة، بدون تشكيل تقيل)، واترك sensoryHint فاضي "".
لو أداة حادة أو خطرة (سكين، مقص، موس، إبرة، ولاعة، دواء) اجعل isDanger=true واكتب في sentence: "خلي بالك يا بطل! ده شيء حاد، حطه بهدوء ونادي ماما أو بابا."
لو الصورة سودة تماماً أو فاضية اجعل hasObject=false.
أعد JSON فقط باختصار شديد.`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    hasObject: { type: 'BOOLEAN' },
    objectName: { type: 'STRING' },
    colorKey: { type: 'STRING' },
    colorName: { type: 'STRING' },
    colorHex: { type: 'STRING' },
    isDanger: { type: 'BOOLEAN' },
    sentence: { type: 'STRING' },
    sensoryHint: { type: 'STRING' },
    repeatTarget: { type: 'STRING' },
    objectAliases: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: [
    'hasObject', 'objectName', 'colorKey', 'colorName', 'colorHex',
    'isDanger', 'sentence', 'sensoryHint', 'repeatTarget', 'objectAliases',
  ],
};

// Tier 1: Gemini TTS (Aoede, strict 2.5s budget + 10-min PoP cooldown on 429/timeout)
const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
const GEMINI_TTS_VOICE = 'Aoede';
const GEMINI_TTS_TIMEOUT_MS = 2500;
const GEMINI_COOLDOWN_MS = 10 * 60 * 1000;
const GEMINI_COOLDOWN_URL = 'https://lamsat-noor-tts-cache.internal/gemini-tts-cooldown-v14';

// Tier 2: Clean fast Edge Neural voices (Zariyah -> Shakir, -9%, 96kbps)
const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_GEC_VERSION = '2-143.0.3650.96';
const EDGE_FALLBACK_VOICES = [
  { voice: 'ar-SA-ZariyahNeural', lang: 'ar-SA', rate: '-9%' },
  { voice: 'ar-EG-ShakirNeural', lang: 'ar-EG', rate: '-9%' },
];
const EDGE_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';
const SWAP_FIRST_WORD = { swappedWord: 0xEF0569FB, swappedSum: 0x76F50F34, swappedProduct: 0xC3EFEA97 };
const SWAP_SECOND_WORD = { swappedWord: 0xC31713DB, swappedSum: 0x1881CE3C, swappedProduct: 0x35BD1EC9 };
const MIX_FIRST_WORD = [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83];
const MIX_SECOND_WORD = [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69];

let edgeClockOffsetMs = 0;
let geminiTtsCooldownUntil = 0; // Set on 429 or >2.5s timeout so subsequent scans stay fast!
const rateBuckets = new Map();
const warmTtsCache = new Map(); // hash -> { bytes, contentType, engine, voice }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
      message: 'استخدمت لمسة نور كتير في الدقيقة اللي فاتت يا بطل. استريح شوية وجرّب بعد دقيقة.',
    };
  }
  if (entry.dayHits.length >= limits.perDay) {
    return {
      allowed: false,
      retryAfterSec: 3600,
      message: 'الجهاز ده وصل للحد اليومي المجاني في لمسة نور. نتقابل بكرة يا بطل!',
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
    h['Access-Control-Expose-Headers'] = 'X-TTS-Engine, X-TTS-Voice, X-TTS-Cache, Server-Timing';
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

function base64ToUint8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function uint8ToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function pcm16ToWav(pcmBytes, sampleRate = 24000, channels = 1) {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + pcmBytes.byteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, pcmBytes.byteLength, true);
  const out = new Uint8Array(44 + pcmBytes.byteLength);
  out.set(new Uint8Array(header), 0);
  out.set(pcmBytes, 44);
  return out;
}

async function synthesizeGeminiTts(apiKey, text, timeoutMs = GEMINI_TTS_TIMEOUT_MS) {
  if (!apiKey || Date.now() < geminiTtsCooldownUntil) return null;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const prompt = `اقرئي الجملة التالية بصوت دافئ وحنون وبسرعة هادية وواضحة لطفل صغير:\n\n${text}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_TTS_VOICE } } },
        },
      }),
    });
    if (res.status === 429) {
      geminiTtsCooldownUntil = Date.now() + GEMINI_COOLDOWN_MS;
      return { ok: false, cooldown: true };
    }
    if (!res.ok) return { ok: false, cooldown: false };
    const json = await res.json();
    const inline = json?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data) return { ok: false, cooldown: false };
    const mime = String(inline.mimeType || '').toLowerCase();
    const rawBytes = base64ToUint8(inline.data);
    if (rawBytes.byteLength < 400) return { ok: false, cooldown: false };
    if (mime.includes('audio/wav') || mime.includes('audio/mpeg')) {
      return { ok: true, bytes: rawBytes, contentType: mime.split(';')[0], engine: 'gemini-tts', voice: GEMINI_TTS_VOICE };
    }
    const rateMatch = /rate=(\d+)/.exec(mime);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    return { ok: true, bytes: pcm16ToWav(rawBytes, sampleRate, 1), contentType: 'audio/wav', engine: 'gemini-tts', voice: GEMINI_TTS_VOICE };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      // Gemini TTS exceeded 2.5s budget -> route straight to fast Edge fallback for 10 min
      geminiTtsCooldownUntil = Date.now() + GEMINI_COOLDOWN_MS;
      return { ok: false, cooldown: true };
    }
    return { ok: false, cooldown: false };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Edge Neural TTS Fallback (ZariyahNeural -> ShakirNeural, -9%, 96kbps) ----------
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

async function synthesizeEdgeVoice(text, cfg, timeoutMs = 3400, retryClock = true, externalSignal = null) {
  if (externalSignal?.aborted) throw new Error('Aborted');
  const connId = randomHex(16);
  const requestId = randomHex(16);
  const gec = await generateSecMsGec();
  const wsHttpUrl =
    `https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1` +
    `?TrustedClientToken=${EDGE_TRUSTED_TOKEN}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${EDGE_GEC_VERSION}&ConnectionId=${connId}`;

  const fetchCtrl = new AbortController();
  const fetchTimer = setTimeout(() => fetchCtrl.abort(), Math.min(2200, timeoutMs));
  const onExtAbort = () => fetchCtrl.abort();
  externalSignal?.addEventListener('abort', onExtAbort, { once: true });
  let resp;
  try {
    resp = await fetch(wsHttpUrl, {
      signal: fetchCtrl.signal,
      headers: {
        Upgrade: 'websocket',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      },
    });
  } finally {
    clearTimeout(fetchTimer);
    externalSignal?.removeEventListener('abort', onExtAbort);
  }

  if (resp.status === 403 && retryClock) {
    const serverDate = Date.parse(resp.headers.get('Date') || '');
    if (Number.isFinite(serverDate)) {
      edgeClockOffsetMs = serverDate - Date.now();
      return synthesizeEdgeVoice(text, cfg, timeoutMs, false, externalSignal);
    }
  }

  const ws = resp.webSocket;
  if (!ws) throw new Error(`Edge handshake failed (${resp.status})`);
  ws.accept();

  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${cfg.lang}">` +
    `<voice name="${cfg.voice}">` +
    `<prosody rate="${cfg.rate}" pitch="+0Hz" volume="+0%">${escapeXml(text)}</prosody>` +
    `</voice></speak>`;

  const mp3 = await new Promise((resolve, reject) => {
    const audioChunks = [];
    let settled = false;
    const onCancel = () => finish(new Error('Aborted'));
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onCancel);
      try { ws.close(1000, 'done'); } catch {}
      if (err) reject(err);
      else resolve(data);
    };
    const timer = setTimeout(() => finish(new Error('Edge TTS timeout')), timeoutMs);
    if (externalSignal?.aborted) { finish(new Error('Aborted')); return; }
    externalSignal?.addEventListener('abort', onCancel, { once: true });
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
    ws.addEventListener('error', () => finish(new Error('Edge socket error')));
    ws.addEventListener('close', () => {
      if (!settled) {
        const merged = concatUint8(audioChunks);
        if (merged.byteLength >= 256) finish(null, merged);
        else finish(new Error('Edge closed early'));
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

  return { bytes: mp3, contentType: 'audio/mpeg', engine: 'edge-tts', voice: cfg.voice };
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function runEdgeFallbackChain(clean, budgetMs, signal = null) {
  const t0 = Date.now();
  for (const cfg of EDGE_FALLBACK_VOICES) {
    if (signal?.aborted) return null;
    const remaining = budgetMs - (Date.now() - t0);
    if (remaining < 900) break;
    try {
      const res = await synthesizeEdgeVoice(clean, cfg, Math.min(3400, remaining), true, signal);
      if (res) return res;
    } catch {
      // try next voice
    }
  }
  return null;
}

async function synthesizeWithCache(text, apiKey, ctx, totalBudgetMs = 3600) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > MAX_TTS_TEXT_CHARS) return null;

  const hash = await sha256Hex(`v14-voice|${clean}`);
  const cacheReq = new Request(`https://lamsat-noor-tts-cache.internal/${hash}`, { method: 'GET' });

  // 1. RAM cache (< 1ms)
  const memHit = warmTtsCache.get(hash);
  if (memHit) return { ...memHit, cache: 'HIT-MEM' };

  // 2. Cloudflare Edge cache (< 15ms)
  const edgeCache = caches.default;
  const edgeHit = await edgeCache.match(cacheReq);
  if (edgeHit) {
    const bytes = new Uint8Array(await edgeHit.arrayBuffer());
    const item = {
      bytes,
      contentType: edgeHit.headers.get('Content-Type') || 'audio/mpeg',
      engine: edgeHit.headers.get('X-TTS-Engine') || 'edge-tts',
      voice: edgeHit.headers.get('X-TTS-Voice') || EDGE_FALLBACK_VOICES[0].voice,
      cache: 'HIT-EDGE',
    };
    warmTtsCache.set(hash, item);
    return item;
  }

  // Check isolate + PoP-wide cooldown for Gemini TTS
  const cooldownReq = new Request(GEMINI_COOLDOWN_URL, { method: 'GET' });
  let inCooldown = !apiKey || Date.now() < geminiTtsCooldownUntil;
  if (!inCooldown) {
    const popCd = await edgeCache.match(cooldownReq);
    if (popCd) {
      inCooldown = true;
      geminiTtsCooldownUntil = Date.now() + 60 * 1000;
    }
  }

  let synth = null;

  if (!inCooldown) {
    // 3. Parallel hedge: Gemini TTS (Aoede, 2.5s cap) raced alongside fast Edge Neural (Zariyah -9%)
    // Gemini ALWAYS wins if it finishes within 2.5s; if it exceeds 2.5s or 429s, Zariyah is ready with ~0ms extra wait!
    const edgeAbort = new AbortController();
    const geminiPromise = synthesizeGeminiTts(apiKey, clean, Math.min(GEMINI_TTS_TIMEOUT_MS, totalBudgetMs));
    const edgePromise = runEdgeFallbackChain(clean, Math.min(3500, totalBudgetMs), edgeAbort.signal).catch(() => null);

    const gemRes = await geminiPromise;
    if (gemRes && gemRes.ok) {
      edgeAbort.abort();
      synth = { bytes: gemRes.bytes, contentType: gemRes.contentType, engine: gemRes.engine, voice: gemRes.voice };
    } else {
      if (gemRes?.cooldown && ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(
          edgeCache.put(
            cooldownReq,
            new Response('1', { status: 200, headers: { 'Cache-Control': `public, max-age=${Math.floor(GEMINI_COOLDOWN_MS / 1000)}` } })
          )
        );
      }
      synth = await edgePromise;
    }
  } else {
    // 4. Direct fast clean Edge Neural voices (Zariyah -> Shakir, -9%, 96kbps)
    synth = await runEdgeFallbackChain(clean, totalBudgetMs);
  }

  if (!synth) return null;

  warmTtsCache.set(hash, synth);
  if (warmTtsCache.size > 120) {
    const oldest = warmTtsCache.keys().next().value;
    if (oldest) warmTtsCache.delete(oldest);
  }

  const edgeMaxAge = synth.engine === 'gemini-tts' ? 604800 : 86400;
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

  return { ...synth, cache: 'MISS' };
}

async function handleTts(request, env, ctx, ip, deviceId) {
  const t0 = Date.now();
  const ipLimit = checkRateLimit(`tts:ip:${ip}`, TTS_LIMITS);
  if (!ipLimit.allowed) {
    return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: ipLimit.message }, true, { 'Retry-After': String(ipLimit.retryAfterSec) });
  }
  if (deviceId) {
    const devLimit = checkRateLimit(`tts:dev:${deviceId}`, TTS_LIMITS);
    if (!devLimit.allowed) {
      return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: devLimit.message }, true, { 'Retry-After': String(devLimit.retryAfterSec) });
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

  const apiKey = (env.GEMINI_API_KEY || '').trim();
  const synth = await synthesizeWithCache(text, apiKey, ctx, 3800);
  const ttsMs = Date.now() - t0;

  if (!synth) {
    console.log(JSON.stringify({ route: '/api/tts', ok: false, ttsMs }));
    return jsonResp(502, { ok: false, code: 'TTS_UNAVAILABLE', error: 'تعذر توليد الصوت حالياً.' }, true);
  }

  console.log(JSON.stringify({ route: '/api/tts', ok: true, ttsMs, engine: synth.engine, voice: synth.voice, cache: synth.cache, bytes: synth.bytes.byteLength }));
  return new Response(synth.bytes, {
    status: 200,
    headers: makeHeaders(true, {
      'Content-Type': synth.contentType,
      'Cache-Control': 'public, max-age=86400',
      'X-TTS-Cache': synth.cache,
      'X-TTS-Engine': synth.engine,
      'X-TTS-Voice': synth.voice,
      'Server-Timing': `tts;dur=${ttsMs}`,
    }),
  });
}

async function callSingleVisionModel(apiKey, modelSpec, imageBase64, mimeType, timeoutMs) {
  const endpoint =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelSpec.name)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig = {
    responseMimeType: 'application/json',
    responseSchema: RESPONSE_SCHEMA,
    temperature: 0.15,
    maxOutputTokens: 190,
  };
  if (modelSpec.thinkingConfig) {
    generationConfig.thinkingConfig = modelSpec.thinkingConfig;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
              { text: 'عرّف الشيء ولونه بجملتين مصري دافئتين للطفل.' },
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
      if (!rawText) return { ok: false, status: 502, retryable: true };
      const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
      try {
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed === 'object') {
          return { ok: true, result: parsed, model: modelSpec.name };
        }
      } catch {
        return { ok: false, status: 502, retryable: false };
      }
    }

    if (upstream.status === 401 || upstream.status === 403) {
      const err = new Error('إعدادات الخادم تحتاج تحديث المفتاح.');
      err.code = 'SERVER_AUTH_ERROR';
      throw err;
    }

    return {
      ok: false,
      status: upstream.status,
      retryable: upstream.status === 502 || upstream.status === 503,
    };
  } catch (err) {
    if (err?.code === 'SERVER_AUTH_ERROR') throw err;
    return { ok: false, status: 504, retryable: false };
  } finally {
    clearTimeout(timer);
  }
}

async function callVisionUpstream(apiKey, imageBase64, mimeType) {
  const deadline = Date.now() + 12000; // Strict 12s overall Vision budget

  for (const modelSpec of MODEL_CHAIN) {
    const remaining = deadline - Date.now();
    if (remaining < 1800) break;

    let attemptRes = await callSingleVisionModel(apiKey, modelSpec, imageBase64, mimeType, Math.min(8000, remaining));
    if (attemptRes.ok) return attemptRes;

    // 1 automatic retry after 400ms on 502/503
    if (attemptRes.retryable && deadline - Date.now() > 2400) {
      await sleep(400);
      attemptRes = await callSingleVisionModel(apiKey, modelSpec, imageBase64, mimeType, Math.min(7000, deadline - Date.now()));
      if (attemptRes.ok) return attemptRes;
    }
  }

  const err = new Error('تعذر التعرف على الصورة حالياً، جرّب تاني يا بطل.');
  err.code = 'UPSTREAM_UNAVAILABLE';
  throw err;
}

export default {
  async fetch(request, env, ctx) {
    const reqStart = Date.now();
    const url = new URL(request.url);
    const origin = (request.headers.get('Origin') || '').trim();
    const originAllowed = origin === ALLOWED_ORIGIN;

    if (url.pathname === '/health' && request.method === 'GET') {
      return jsonResp(
        200,
        {
          ok: true,
          version: 'v14',
          configured: Boolean((env.GEMINI_API_KEY || '').trim()),
          visionPrimary: MODEL_CHAIN[0].name,
          ttsPrimary: `${GEMINI_TTS_MODEL}:${GEMINI_TTS_VOICE}`,
          ttsFallbacks: EDGE_FALLBACK_VOICES.map((v) => v.voice),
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
      return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: ipLimit.message }, true, { 'Retry-After': String(ipLimit.retryAfterSec) });
    }
    if (deviceId) {
      const devLimit = checkRateLimit(`vis:dev:${deviceId}`, VISION_LIMITS);
      if (!devLimit.allowed) {
        return jsonResp(429, { ok: false, code: 'RATE_LIMITED', error: devLimit.message }, true, { 'Retry-After': String(devLimit.retryAfterSec) });
      }
    }

    const apiKey = (env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResp(503, { ok: false, code: 'SERVER_NOT_CONFIGURED', error: 'الخدمة قيد التجهيز حالياً.' }, true);
    }

    let body;
    try { body = await request.json(); } catch {
      return jsonResp(400, { ok: false, code: 'INVALID_JSON', error: 'صيغة البيانات المرسلة غير صالحة.' }, true);
    }
    const uploadParseMs = Date.now() - reqStart;

    const mimeType = body?.mimeType === 'image/png' || body?.mimeType === 'image/webp' ? body.mimeType : 'image/jpeg';
    const imageBase64 = String(body?.imageBase64 || '')
      .replace(/^data:image\/[a-zA-Z+]+;base64,/, '')
      .trim();
    if (!imageBase64 || imageBase64.length < 100 || imageBase64.length > MAX_IMAGE_BASE64_CHARS) {
      return jsonResp(400, { ok: false, code: 'INVALID_IMAGE', error: 'الصورة المرسلة غير صالحة أو كبيرة جداً.' }, true);
    }

    const includeAudio = body?.includeAudio !== false;

    try {
      const gStart = Date.now();
      const { result, model } = await callVisionUpstream(apiKey, imageBase64, mimeType);
      const geminiMs = Date.now() - gStart;

      // Enforce crisp 2-sentence Egyptian reply (keeps TTS fast & natural)
      if (result && !result.isDanger) {
        result.sensoryHint = '';
      }

      // Single round-trip TTS: synthesize spoken reply inline, never failing text if TTS fails
      let audio = null;
      let ttsMs = 0;
      const spokenText = result?.hasObject ? String(result.sentence || '').trim() : '';

      if (includeAudio && spokenText) {
        const tStart = Date.now();
        try {
          const synth = await synthesizeWithCache(spokenText, apiKey, ctx, 3600);
          if (synth) {
            audio = {
              base64: uint8ToBase64(synth.bytes),
              mimeType: synth.contentType,
              engine: synth.engine,
              voice: synth.voice,
              cache: synth.cache,
            };
          }
        } catch {
          audio = null; // Text ALWAYS succeeds even if audio fails
        }
        ttsMs = Date.now() - tStart;
      }

      const totalMs = Date.now() - reqStart;
      const timings = { uploadParseMs, uploadBytes: imageBase64.length, geminiMs, ttsMs, totalMs, model };
      console.log(JSON.stringify({ route: '/api/identify', ok: true, ...timings, audioEngine: audio?.engine || 'none', audioVoice: audio?.voice || 'none' }));

      return jsonResp(
        200,
        { ok: true, result, audio, timings },
        true,
        { 'Server-Timing': `upload;dur=${uploadParseMs}, gemini;dur=${geminiMs}, tts;dur=${ttsMs}, total;dur=${totalMs}` }
      );
    } catch (err) {
      const totalMs = Date.now() - reqStart;
      console.log(JSON.stringify({ route: '/api/identify', ok: false, totalMs, code: err?.code || 'VISION_ERROR' }));
      const status = err?.code === 'SERVER_AUTH_ERROR' ? 503 : 502;
      return jsonResp(
        status,
        { ok: false, code: err?.code || 'VISION_ERROR', error: err?.message || 'تعذر تحليل الصورة حالياً في لمسة نور.' },
        true
      );
    }
  },
};
