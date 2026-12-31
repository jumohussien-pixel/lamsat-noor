/**
 * لمسة نور — Egyptian Arabic Voice Coach (Edge Neural TTS ar-EG-SalmaNeural + Browser Fallback + Patient STT)
 *
 * Key behaviour:
 *  - Fetches warm Egyptian Arabic MP3 from /api/tts (Cloudflare Worker) with client cache.
 *  - Automatically falls back to browser SpeechSynthesis if offline, endpoint fails, or audio playback is blocked.
 *  - speak() resolves ONLY after audio/speech truly finishes (or is cancelled/muted).
 *  - listen() waits patiently for the child to speak with auto-restart.
 */

import {
  ARABIC_SPEECH_CONFIG,
  selectBestArabicVoice,
} from '../agent_skills/arabic-web-speech/arabic-speech-config.js';
import { evaluateChildRepetition } from '../agent_skills/arabic-web-speech/arabic-speech-matching.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PROD_TTS_URL = 'https://lamsat-noor-proxy.gamalhussien2407.workers.dev/api/tts';
const DEVICE_ID_STORAGE_KEY = 'lamsat_noor_device_id_v1';
const PERSISTENT_AUDIO_CACHE = 'lamsat-noor-audio-v14';
const MAX_CLIENT_TTS_CACHE = 80;
const CLOUD_TTS_TIMEOUT_MS = 4000; // Strict 4s timeout -> guaranteed browser fallback at 0.90 speed

function base64ToBlob(b64, mimeType) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType || 'audio/mpeg' });
}

function createSilentWavBlob() {
  const buf = new ArrayBuffer(44);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, 0, true);
  return new Blob([buf], { type: 'audio/wav' });
}

function getTtsEndpoint() {
  if (typeof window === 'undefined') return PROD_TTS_URL;
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return '/api/tts';
  return PROD_TTS_URL;
}

function getAnonymousDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (!id || !/^[a-zA-Z0-9_-]{12,64}$/.test(id)) {
      const bytes = new Uint8Array(12);
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        crypto.getRandomValues(bytes);
        id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      } else {
        id = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      }
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, id);
    }
    return id;
  } catch {
    return 'anonymous-device';
  }
}

export class ArabicVoiceCoach {
  constructor() {
    this.synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    this.RecognitionClass =
      typeof window !== 'undefined'
        ? window.SpeechRecognition || window.webkitSpeechRecognition || null
        : null;

    this.selectedVoice = null;
    this.isMuted = false;
    this.micPermission = 'unknown'; // unknown | granted | denied
    this.deviceId = getAnonymousDeviceId();
    this.ttsEndpointOverride = null;
    this.lastVoiceEngine = 'none'; // 'gemini-tts' | 'edge-tts' | 'browser-fallback' | 'none'
    this.lastVoiceName = '';
    this._audioUnlocked = false;
    this._sharedAudio = typeof Audio !== 'undefined' ? new Audio() : null;

    this._speakToken = 0;
    this._currentUtterance = null;
    this._currentAudio = null;
    this._currentAudioUrl = null;
    this._currentAbort = null;
    this._cancelListen = null;
    this._audioCache = new Map(); // normalizedText -> Blob

    this._initVoices();
  }

  _initVoices() {
    if (!this.synth) return;
    const load = () => {
      this.selectedVoice = selectBestArabicVoice(this.synth.getVoices());
    };
    load();
    if (typeof this.synth.onvoiceschanged !== 'undefined') {
      this.synth.onvoiceschanged = load;
    }
  }

  async ensureMicPermission(forceRetry = false) {
    if (this.micPermission === 'granted') return true;

    if (typeof navigator !== 'undefined' && navigator.permissions && navigator.permissions.query) {
      try {
        const perm = await navigator.permissions.query({ name: 'microphone' });
        if (perm.state === 'granted') {
          this.micPermission = 'granted';
          return true;
        }
        if (perm.state === 'denied') {
          this.micPermission = 'denied';
          return false;
        }
      } catch {
        // Permissions API for microphone is not supported in all browsers
      }
    }

    if (this.micPermission === 'denied' && !forceRetry) {
      return false;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.micPermission = 'denied';
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
      this.micPermission = 'granted';
      return true;
    } catch {
      this.micPermission = 'denied';
      return false;
    }
  }

  _stopAudioPlayback() {
    if (this._currentAbort) {
      try {
        this._currentAbort.abort();
      } catch {
        // ignore
      }
      this._currentAbort = null;
    }
    if (this._currentAudio) {
      try {
        this._currentAudio.onended = null;
        this._currentAudio.onerror = null;
        this._currentAudio.pause();
        this._currentAudio.removeAttribute('src');
        this._currentAudio.load();
      } catch {
        // ignore
      }
      this._currentAudio = null;
    }
    if (this._currentAudioUrl) {
      try {
        URL.revokeObjectURL(this._currentAudioUrl);
      } catch {
        // ignore
      }
      this._currentAudioUrl = null;
    }
  }

  /**
   * Must be called synchronously inside a user tap/click handler on Android/iOS
   * so subsequent async audio playback is never blocked by mobile autoplay policy.
   */
  unlockAudio() {
    if (this._audioUnlocked || !this._sharedAudio) return;
    this._audioUnlocked = true;
    try {
      const url = URL.createObjectURL(createSilentWavBlob());
      this._sharedAudio.src = url;
      this._sharedAudio.volume = 0.01;
      const p = this._sharedAudio.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (this._sharedAudio.src === url) {
            this._sharedAudio.pause();
          }
          this._sharedAudio.volume = 1;
          URL.revokeObjectURL(url);
        }).catch(() => {
          this._sharedAudio.volume = 1;
          URL.revokeObjectURL(url);
          this._audioUnlocked = false;
        });
      }
    } catch {
      this._audioUnlocked = false;
    }
  }

  /**
   * Immediate zero-network local cue inside a tap ("ثانية واحدة أشوفلك").
   * Stopped instantaneously the moment the real reply arrives.
   */
  speakLocalInstant(text) {
    if (!text || this.isMuted || !this.synth) return;
    try {
      this.synth.cancel();
      const u = new SpeechSynthesisUtterance(String(text));
      u.lang = this.selectedVoice?.lang || 'ar-EG';
      if (this.selectedVoice) u.voice = this.selectedVoice;
      u.rate = 0.95;
      u.pitch = 1.02;
      u.volume = 1.0;
      this._currentUtterance = u;
      this.synth.speak(u);
    } catch {
      // ignore
    }
  }

  stopLocalFiller() {
    if (this.synth) {
      try { this.synth.cancel(); } catch {}
    }
  }

  setMuted(muted) {
    this.isMuted = Boolean(muted);
    if (this.isMuted) {
      this._speakToken += 1;
      this._stopAudioPlayback();
      if (this.synth) this.synth.cancel();
    }
  }

  supportsListening() {
    return Boolean(this.RecognitionClass);
  }

  cancelListening() {
    if (this._cancelListen) this._cancelListen();
  }

  stopAll() {
    this._speakToken += 1;
    this._stopAudioPlayback();
    if (this.synth) this.synth.cancel();
    this.cancelListening();
  }

  async _readPersistentAudio(cleanText) {
    if (typeof caches === 'undefined') return null;
    try {
      const cache = await caches.open(PERSISTENT_AUDIO_CACHE);
      const hit = await cache.match(`/__tts/${encodeURIComponent(cleanText)}`);
      if (!hit) return null;
      const blob = await hit.blob();
      if (!blob || blob.size < 200) return null;
      return {
        blob,
        engine: hit.headers.get('X-TTS-Engine') || 'gemini-tts',
      };
    } catch {
      return null;
    }
  }

  async _writePersistentAudio(cleanText, blob, engine) {
    if (typeof caches === 'undefined') return;
    try {
      const cache = await caches.open(PERSISTENT_AUDIO_CACHE);
      await cache.put(
        `/__tts/${encodeURIComponent(cleanText)}`,
        new Response(blob, {
          headers: {
            'Content-Type': blob.type || 'audio/wav',
            'X-TTS-Engine': engine,
          },
        })
      );
    } catch {
      // ignore storage quota errors
    }
  }

  async _fetchStudioTtsBlob(text, token) {
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
    if (!cleanText || cleanText.length > 400) return null;

    const cached = this._audioCache.get(cleanText);
    if (cached) return cached;

    const diskCached = await this._readPersistentAudio(cleanText);
    if (diskCached) {
      this._audioCache.set(cleanText, diskCached);
      return diskCached;
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;

    const controller = new AbortController();
    this._currentAbort = controller;
    const timer = setTimeout(() => controller.abort(), CLOUD_TTS_TIMEOUT_MS);

    try {
      const endpoint = this.ttsEndpointOverride || getTtsEndpoint();
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Id': this.deviceId,
        },
        body: JSON.stringify({ text: cleanText }),
        signal: controller.signal,
      });

      if (!res.ok || token !== this._speakToken || this.isMuted) return null;
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('audio/')) return null;

      const engine = res.headers.get('x-tts-engine') || 'edge-tts';
      const voiceName = res.headers.get('x-tts-voice') || '';
      const blob = await res.blob();
      if (!blob || blob.size < 200) return null;

      const item = { blob, engine, voice: voiceName };
      this._audioCache.set(cleanText, item);
      if (this._audioCache.size > MAX_CLIENT_TTS_CACHE) {
        const oldest = this._audioCache.keys().next().value;
        if (oldest) this._audioCache.delete(oldest);
      }
      this._writePersistentAudio(cleanText, blob, engine);
      return item;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (this._currentAbort === controller) this._currentAbort = null;
    }
  }

  _playAudioBlob(blob, token) {
    return new Promise((resolve) => {
      if (this.isMuted || token !== this._speakToken) {
        resolve(true);
        return;
      }

      const objectUrl = URL.createObjectURL(blob);
      const audio = this._sharedAudio || new Audio();
      audio.volume = 1;
      audio.preload = 'auto';
      audio.src = objectUrl;
      this._currentAudio = audio;
      this._currentAudioUrl = objectUrl;

      let settled = false;
      const finish = (playedOk) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        if (this._currentAudio === audio) {
          audio.onended = null;
          audio.onerror = null;
          this._currentAudio = null;
        }
        if (this._currentAudioUrl === objectUrl) {
          this._currentAudioUrl = null;
        }
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // ignore
        }
        resolve(playedOk);
      };

      const hardTimer = setTimeout(() => finish(true), 25000);
      audio.onended = () => finish(true);
      audio.onerror = () => finish(false);

      const playPromise = audio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise.catch(() => finish(false));
      }
    });
  }

  /**
   * Plays audio already bundled in the /api/identify response (zero extra network round-trip),
   * falling back seamlessly to speak(text) -> browser SpeechSynthesis (rate 0.90) if missing or blocked.
   */
  async speakWithInlineAudio(text, inlineAudio) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean || this.isMuted) return;

    if (inlineAudio && inlineAudio.base64) {
      const token = ++this._speakToken;
      this._stopAudioPlayback();
      this.stopLocalFiller();
      try {
        const blob = base64ToBlob(inlineAudio.base64, inlineAudio.mimeType);
        const engine = inlineAudio.engine || 'edge-tts';
        const voiceName = inlineAudio.voice || '';
        if (blob.size >= 200) {
          this._audioCache.set(clean, { blob, engine, voice: voiceName });
          this._writePersistentAudio(clean, blob, engine);
          const playedOk = await this._playAudioBlob(blob, token);
          if (this.isMuted || token !== this._speakToken) return;
          if (playedOk) {
            this.lastVoiceEngine = engine;
            this.lastVoiceName = voiceName;
            return;
          }
        }
      } catch {
        // fall through to normal speak()
      }
    }

    await this.speak(clean);
  }

  async _speakWithBrowserFallback(text, token) {
    if (!this.synth || this.isMuted || token !== this._speakToken) return;
    this.lastVoiceEngine = 'browser-fallback';
    this.synth.cancel();
    await delay(50);

    const sentences = String(text)
      .split(/(?<=[.!؟?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (let i = 0; i < sentences.length; i++) {
      if (this.isMuted || token !== this._speakToken) return;
      await this._speakOneBrowser(sentences[i], token);
      if (this.isMuted || token !== this._speakToken) return;
      if (i < sentences.length - 1) {
        await delay(ARABIC_SPEECH_CONFIG.pauseBetweenSentencesMs);
      }
    }
  }

  /**
   * Speaks text with studio Arabic Fusha (Gemini Aoede -> Edge Zariyah fallback),
   * falling back automatically to browser SpeechSynthesis on any network/audio issue.
   */
  async speak(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean || this.isMuted) return;

    const token = ++this._speakToken;
    this._stopAudioPlayback();
    if (this.synth) this.synth.cancel();

    const item = await this._fetchStudioTtsBlob(clean, token);
    if (this.isMuted || token !== this._speakToken) return;

    if (item && item.blob) {
      const playedOk = await this._playAudioBlob(item.blob, token);
      if (this.isMuted || token !== this._speakToken) return;
      if (playedOk) {
        this.lastVoiceEngine = item.engine || 'edge-tts';
        this.lastVoiceName = item.voice || '';
        return;
      }
    }

    await this._speakWithBrowserFallback(clean, token);
  }

  _speakOneBrowser(text, token) {
    return new Promise((resolve) => {
      if (this.isMuted || token !== this._speakToken) {
        resolve();
        return;
      }
      const profile = ARABIC_SPEECH_CONFIG.kidsVoice;

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = this.selectedVoice?.lang || 'ar-SA';
      if (this.selectedVoice) utterance.voice = this.selectedVoice;
      utterance.rate = profile.rate;
      utterance.pitch = profile.pitch;
      utterance.volume = profile.volume;
      this._currentUtterance = utterance;

      const startedAt = Date.now();
      let started = false;
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(hardTimer);
        resolve();
      };

      utterance.onstart = () => {
        started = true;
      };
      utterance.onend = () => {
        const check = () => {
          if (!this.synth.speaking || token !== this._speakToken) finish();
          else setTimeout(check, 80);
        };
        check();
      };
      utterance.onerror = finish;

      const poll = setInterval(() => {
        if (token !== this._speakToken) return finish();
        const silent = !this.synth.speaking && !this.synth.pending;
        if (started && silent) finish();
        if (!started && silent && Date.now() - startedAt > 2500) finish();
      }, 250);

      const hardTimer = setTimeout(finish, 4000 + text.length * 220);

      this.synth.speak(utterance);
    });
  }

  /**
   * Patiently listens to the child.
   * Resolves { status, transcript, candidates } where status is one of:
   * 'ok' | 'no-speech' | 'denied' | 'network' | 'unsupported' | 'cancelled' | 'error'
   */
  listen({ onInterim = null, onSpeechStart = null } = {}) {
    this.cancelListening();

    return new Promise((resolve) => {
      if (!this.RecognitionClass) {
        resolve({ status: 'unsupported', transcript: '', candidates: [] });
        return;
      }

      const cfg = ARABIC_SPEECH_CONFIG;
      const startedAt = Date.now();
      const candidates = new Set();
      let latestText = '';
      let heard = false;
      let settled = false;
      let restarts = 0;
      let recognition = null;
      let silenceTimer = null;

      const finish = (status) => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        clearTimeout(hardTimer);
        clearTimeout(silenceTimer);
        if (this._cancelListen === cancel) this._cancelListen = null;
        if (recognition) {
          recognition.onresult = null;
          recognition.onerror = null;
          recognition.onend = null;
          try {
            recognition.abort();
          } catch {
            // ignore
          }
        }
        resolve({
          status,
          transcript: latestText.trim(),
          candidates: [...candidates].filter(Boolean),
        });
      };

      const cancel = () => finish('cancelled');
      this._cancelListen = cancel;

      const waitTimer = setTimeout(() => {
        if (!heard) finish('no-speech');
      }, cfg.micStartDelayMs + cfg.waitForSpeechMs);

      const hardTimer = setTimeout(
        () => finish(heard ? 'ok' : 'no-speech'),
        cfg.micStartDelayMs + cfg.waitForSpeechMs + 9000
      );

      const armSilenceTimer = () => {
        clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => finish('ok'), cfg.silenceAfterSpeechMs);
      };

      const startRecognizer = () => {
        if (settled) return;
        recognition = new this.RecognitionClass();
        recognition.lang = cfg.recognitionLang;
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.maxAlternatives = 5;

        recognition.onresult = (event) => {
          let finals = '';
          let interim = '';
          for (let i = 0; i < event.results.length; i++) {
            const res = event.results[i];
            for (let a = 0; a < res.length; a++) {
              candidates.add((res[a].transcript || '').trim());
            }
            if (res.isFinal) finals += ` ${res[0].transcript}`;
            else interim += ` ${res[0].transcript}`;
          }
          latestText = `${finals} ${interim}`.replace(/\s+/g, ' ').trim();
          if (!latestText) return;

          candidates.add(latestText);
          if (!heard) {
            heard = true;
            if (onSpeechStart) onSpeechStart();
          }
          if (onInterim) onInterim(latestText);
          armSilenceTimer();
        };

        recognition.onerror = (event) => {
          const err = event.error;
          if (err === 'not-allowed' || err === 'service-not-allowed' || err === 'audio-capture') {
            finish('denied');
          } else if (err === 'network') {
            finish('network');
          }
        };

        recognition.onend = () => {
          if (settled) return;
          if (heard) {
            finish('ok');
            return;
          }
          const elapsed = Date.now() - startedAt;
          if (elapsed < cfg.micStartDelayMs + cfg.waitForSpeechMs - 300 && restarts < 15) {
            restarts += 1;
            setTimeout(startRecognizer, 150);
          } else {
            finish('no-speech');
          }
        };

        try {
          recognition.start();
        } catch {
          finish('error');
        }
      };

      setTimeout(startRecognizer, cfg.micStartDelayMs);
    });
  }

  evaluate(listenResult, detection) {
    const texts = [listenResult.transcript, ...(listenResult.candidates || [])];
    return evaluateChildRepetition(texts, detection.objectAliases, detection.colorAliases);
  }
}
