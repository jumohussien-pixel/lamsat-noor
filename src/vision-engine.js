/**
 * لمسة نور — Smart Visual Recognition Engine (Client)
 * Strictly proxy-only: NEVER holds any API key and NEVER calls external AI APIs
 * directly from the browser. All recognition requests go through our own backend
 * endpoint (/api/identify) with an anonymous per-device identifier for rate limiting.
 */

import { COLOR_SPOKEN_VARIANTS } from '../agent_skills/arabic-web-speech/arabic-speech-matching.js';

const DEVICE_ID_STORAGE_KEY = 'lamsat_noor_device_id_v1';
const PROD_PROXY_URL = 'https://lamsat-noor-proxy.gamalhussien2407.workers.dev/api/identify';

function getIdentifyEndpoint() {
  if (typeof window === 'undefined') return PROD_PROXY_URL;
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return '/api/identify';
  return PROD_PROXY_URL;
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

export const DEMO_DETECTIONS = {
  spoon: {
    hasObject: true,
    className: 'silver_spoon',
    objectName: 'مَعْلَقَة',
    category: 'utensil',
    colorKey: 'silver',
    colorName: 'فِضِّي',
    colorHex: '#C4CCD4',
    isDanger: false,
    sentence: 'دِي مَعْلَقَة، وِلُونْهَا فِضِّي.',
    repeatTarget: 'مَعْلَقَة فِضِّي',
    objectAliases: ['ملعقة', 'معلقة', 'معلأة'],
    colorAliases: ['فضي', 'فضية', ...COLOR_SPOKEN_VARIANTS.silver],
    sensoryHint: 'اللُّون الفِضِّي بِيِلْمَع وَبَارِد زَيّ المَعَادِن وَالنُّجُوم.',
    funFact: 'إِحْنَا بِنَاكُل بِالمَعْلَقَة الأَكْل الحِلْو.',
  },
  cup: {
    hasObject: true,
    className: 'blue_cup',
    objectName: 'كُوبْ',
    category: 'utensil',
    colorKey: 'blue',
    colorName: 'أَزْرَق',
    colorHex: '#3B82F6',
    isDanger: false,
    sentence: 'دَه كُوبْ، وِلُونُه أَزْرَق.',
    repeatTarget: 'كُوبْ أَزْرَق',
    objectAliases: ['كوب', 'كوباية', 'كباية', 'مج', 'فنجان'],
    colorAliases: ['أزرق', 'زرقاء', ...COLOR_SPOKEN_VARIANTS.blue],
    sensoryHint: 'اللُّون الأَزْرَق هَادِي وَمُنْعِش زَيّ مَيِّة البَحْر وَالسَّمَا.',
    funFact: 'بِنِشْرَب المَيَّة وَالعَصِير فِي الكُوبْ.',
  },
  apple: {
    hasObject: true,
    className: 'red_apple',
    objectName: 'تُفَّاحَة',
    category: 'food',
    colorKey: 'red',
    colorName: 'أَحْمَر',
    colorHex: '#EF4444',
    isDanger: false,
    sentence: 'دِي تُفَّاحَة، وِلُونْهَا أَحْمَر.',
    repeatTarget: 'تُفَّاحَة حَمْرَا',
    objectAliases: ['تفاحة', 'تفاح', 'تفاحه'],
    colorAliases: ['أحمر', 'حمراء', ...COLOR_SPOKEN_VARIANTS.red],
    sensoryHint: 'اللُّون الأَحْمَر دَافِي وَحَيَوِي زَيّ الفَرَاوْلَة.',
    funFact: 'التُّفَّاحَة فَاكْهَة لَذِيذَة وَمُقَرْمِشَة وَبِتْقَوِّي جِسْمِنَا.',
  },
  sandwich: {
    hasObject: true,
    className: 'cheese_sandwich',
    objectName: 'سَنْدَوِتْش جِبْنَة',
    category: 'food',
    colorKey: 'yellow',
    colorName: 'أَصْفَر',
    colorHex: '#EAB308',
    isDanger: false,
    sentence: 'دَه سَنْدَوِتْش جِبْنَة، وِلُونُه أَصْفَر.',
    repeatTarget: 'سَنْدَوِتْش جِبْنَة',
    objectAliases: ['شطيرة', 'شطيرة جبن', 'سندوتش', 'ساندوتش', 'سندويتش', 'جبن', 'جبنة', 'عيش'],
    colorAliases: ['أصفر', 'صفراء', ...COLOR_SPOKEN_VARIANTS.yellow],
    sensoryHint: 'اللُّون الأَصْفَر دَافِي وَمُنَوَّر زَيّ نُور الشَّمْس.',
    funFact: 'سَنْدَوِتْش الجِبْنَة بِيِدِّيك طَاقَة وَنَشَاط طُول اليُوم.',
  },
  scissors: {
    hasObject: true,
    className: 'scissors',
    objectName: 'مَقَصّ',
    category: 'danger',
    colorKey: 'silver',
    colorName: 'فِضِّي',
    colorHex: '#C4CCD4',
    isDanger: true,
    sentence: 'خَلِّي بَالَك يَا بَطَل! دَه مَقَصّ حَادّ، حُطُّه بِهُدُوء عَلَى التَّرَابِيزَة وَنَادِي مَامَا أَوْ بَابَا.',
    repeatTarget: '',
    objectAliases: ['مقص'],
    colorAliases: ['فضي'],
    sensoryHint: 'درع الأمان الذكي: تم رصد أداة حادة لحماية الطفل.',
    funFact: '',
  },
};

export function createDemoDetection(key) {
  const item = DEMO_DETECTIONS[key];
  return item ? { ...item } : null;
}

function enrichResult(raw) {
  const r = Array.isArray(raw) ? raw[0] || {} : raw || {};
  const colorKey = r.colorKey || 'gray';
  const extraColors = COLOR_SPOKEN_VARIANTS[colorKey] || [];
  const objectName = r.objectName || 'شيء';
  const colorName = r.colorName || 'رمادي';
  const isDanger = Boolean(r.isDanger);
  const defaultSentence = isDanger
    ? `خَلِّي بَالَك يَا بَطَل! دَه ${objectName} حَادّ، حُطُّه بِهُدُوء عَلَى التَّرَابِيزَة وَنَادِي مَامَا أَوْ بَابَا.`
    : `دَه ${objectName}، وِلُونُه ${colorName}.`;

  return {
    hasObject: r.hasObject !== undefined ? Boolean(r.hasObject) : Boolean(r.objectName),
    guidance: r.guidance || '',
    className: r.className || r.objectKey || 'object',
    objectName,
    category: isDanger ? 'danger' : r.category || 'everyday',
    colorKey,
    colorName,
    colorHex: /^#[0-9a-fA-F]{6}$/.test(r.colorHex || '') ? r.colorHex : '#94A3B8',
    isDanger,
    sentence: r.sentence || defaultSentence,
    repeatTarget: isDanger ? '' : r.repeatTarget || `${objectName} ${colorName}`.trim(),
    objectAliases: [...new Set([...(Array.isArray(r.objectAliases) ? r.objectAliases : []), objectName].filter(Boolean))],
    colorAliases: [...new Set([...(Array.isArray(r.colorAliases) ? r.colorAliases : []), colorName, ...extraColors].filter(Boolean))],
    sensoryHint: r.sensoryHint || (isDanger ? 'درع الأمان الذكي: تم رصد أداة غير آمنة لحماية الطفل.' : ''),
    funFact: isDanger ? '' : r.funFact || '',
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      const timeoutErr = new Error('انتهت مهلة الانتظار.');
      timeoutErr.code = 'TIMEOUT';
      throw timeoutErr;
    }
    const netErr = new Error('النت ضعيف، حاول تاني.');
    netErr.code = 'NETWORK_ERROR';
    throw netErr;
  } finally {
    clearTimeout(timer);
  }
}

export class VisionEngine {
  constructor() {
    this.captureCanvas = document.createElement('canvas');
    this.captureCtx = this.captureCanvas.getContext('2d');
    this.hashCanvas = document.createElement('canvas');
    this.hashCanvas.width = 9;
    this.hashCanvas.height = 8;
    this.hashCtx = this.hashCanvas.getContext('2d', { willReadFrequently: true });
    this.lastFrameHash = '';
    this.isBusy = false;
    this.deviceId = getAnonymousDeviceId();
  }

  async init() {
    // Proxy endpoint (/api/identify) is always used — no client-side key setup needed.
  }

  computeFrameHash(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) return '';
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    const sw = Math.round(vw * 0.78);
    const sh = Math.round(vh * 0.78);
    const sx = Math.round((vw - sw) / 2);
    const sy = Math.round((vh - sh) / 2);

    this.hashCtx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, 9, 8);
    const { data } = this.hashCtx.getImageData(0, 0, 9, 8);
    let bits = '';
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const i1 = (y * 9 + x) * 4;
        const i2 = (y * 9 + x + 1) * 4;
        const l1 = data[i1] * 0.299 + data[i1 + 1] * 0.587 + data[i1 + 2] * 0.114;
        const l2 = data[i2] * 0.299 + data[i2 + 1] * 0.587 + data[i2 + 2] * 0.114;
        bits += l1 > l2 ? '1' : '0';
      }
    }
    return bits;
  }

  hasFrameChanged(videoEl, minBitDiff = 5) {
    const hash = this.computeFrameHash(videoEl);
    if (!hash) return false;
    if (!this.lastFrameHash) return true;
    let diff = 0;
    for (let i = 0; i < hash.length; i++) {
      if (hash[i] !== this.lastFrameHash[i]) diff++;
    }
    return diff >= minBitDiff;
  }

  resetFrameCache() {
    this.lastFrameHash = '';
  }

  captureLaserSnapshot(videoEl) {
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      return null;
    }

    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    const cropRatio = 0.84;
    const sw = Math.round(vw * cropRatio);
    const sh = Math.round(vh * cropRatio);
    const sx = Math.round((vw - sw) / 2);
    const sy = Math.round((vh - sh) / 2);

    const effectiveType = navigator?.connection?.effectiveType || '4g';
    const isSlowNet = ['slow-2g', '2g', '3g'].includes(effectiveType);
    const maxDim = isSlowNet ? 384 : 540;
    const jpegQuality = isSlowNet ? 0.68 : 0.8;

    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const dw = Math.max(160, Math.round(sw * scale));
    const dh = Math.max(120, Math.round(sh * scale));

    this.captureCanvas.width = dw;
    this.captureCanvas.height = dh;
    this.captureCtx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, dw, dh);
    this.lastFrameHash = this.computeFrameHash(videoEl);

    const dataUrl = this.captureCanvas.toDataURL('image/jpeg', jpegQuality);
    return dataUrl.split(',')[1] || null;
  }

  async _identifyViaProxy(imageBase64) {
    const res = await fetchWithTimeout(
      getIdentifyEndpoint(),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Device-Id': this.deviceId,
        },
        body: JSON.stringify({ imageBase64, mimeType: 'image/jpeg' }),
      },
      15000
    );

    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json().catch(() => ({})) : {};

    if (res.status === 429) {
      const err = new Error(
        data.error || 'استخدمت لمسة نور كثيراً الآن يا بطل. استرح دقيقة ثم جرّب مرة أخرى.'
      );
      err.code = 'RATE_LIMITED';
      throw err;
    }

    if (!res.ok || !data.ok || !data.result) {
      const err = new Error(data.error || 'تعذر التعرف على الصورة الآن. جرّب مرة أخرى.');
      err.code = data.code || 'NO_RESPONSE';
      throw err;
    }

    return enrichResult(data.result);
  }

  async identifyFrame(videoEl) {
    if (this.isBusy) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const err = new Error('النت ضعيف، حاول تاني.');
      err.code = 'NETWORK_ERROR';
      throw err;
    }

    const imageBase64 = this.captureLaserSnapshot(videoEl);
    if (!imageBase64) return null;

    this.isBusy = true;
    try {
      return await this._identifyViaProxy(imageBase64);
    } finally {
      this.isBusy = false;
    }
  }
}
