/**
 * لمسة نور — Task 4: Auto-Save Persistence & Crash-Recovery Shield
 * Persists stars, discoveries history, mode, mute setting, active screen, and last item
 * so closing and reopening the app restores everything exactly as it was.
 */

const STATE_STORAGE_KEY = 'lamsat_noor_state_v2';

const DEFAULT_SAVED_STATE = {
  stars: 0,
  history: [],
  muted: false,
  screen: 'welcome', // 'welcome' | 'main'
  lastTarget: null,
  savedAt: 0,
};

/**
 * Safely reads persisted app state from localStorage (never throws even in private mode).
 */
export function loadSavedAppState() {
  try {
    const raw = localStorage.getItem(STATE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SAVED_STATE };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_SAVED_STATE };

    return {
      stars: Number.isFinite(parsed.stars) && parsed.stars >= 0 ? Math.floor(parsed.stars) : 0,
      history: Array.isArray(parsed.history) ? parsed.history.slice(0, 30) : [],
      muted: Boolean(parsed.muted),
      screen: parsed.screen === 'main' ? 'main' : 'welcome',
      lastTarget:
        parsed.lastTarget && typeof parsed.lastTarget === 'object' && parsed.lastTarget.sentence
          ? parsed.lastTarget
          : null,
      savedAt: Number(parsed.savedAt) || 0,
    };
  } catch {
    return { ...DEFAULT_SAVED_STATE };
  }
}

/**
 * Safely writes app state to localStorage (auto-save on every action & before closing).
 */
export function saveAppState(partial) {
  try {
    const current = loadSavedAppState();
    const next = {
      ...current,
      ...partial,
      savedAt: Date.now(),
    };
    localStorage.setItem(STATE_STORAGE_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

/**
 * Retries an async operation up to maxAttempts times when network is weak
 * or recognition does not respond, calling onRetry before each retry.
 */
export async function retrySafely(fn, { maxAttempts = 3, baseDelayMs = 1200, shouldRetry, onRetry } = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      const canRetry = attempt < maxAttempts && (!shouldRetry || shouldRetry(err));
      if (!canRetry) {
        throw err;
      }
      if (onRetry) {
        await onRetry(err, attempt, maxAttempts);
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
  throw lastError;
}

function isBenignRuntimeError(errOrMsg) {
  const name = errOrMsg && typeof errOrMsg === 'object' ? String(errOrMsg.name || '') : '';
  const msg =
    errOrMsg && typeof errOrMsg === 'object'
      ? String(errOrMsg.message || '')
      : String(errOrMsg || '');

  if (['AbortError', 'NotAllowedError', 'NotReadableError', 'OverconstrainedError'].includes(name)) {
    return true;
  }
  if (/ResizeObserver loop|Script error\.?$|The play\(\) request was interrupted/i.test(msg)) {
    return true;
  }
  return false;
}

/**
 * Installs global runtime crash protection and accidental mobile back-button protection.
 * Only recovers on genuine unexpected app errors (never ejecting the user on benign browser events).
 */
export function installAppSafetyGuards({ onRecoverHome, onWrongBackPress, shouldInterceptBack }) {
  let lastRecoverAt = 0;

  const safeRecover = (kind) => {
    const now = Date.now();
    if (now - lastRecoverAt < 3000) return;
    lastRecoverAt = now;
    try {
      if (onRecoverHome) onRecoverHome(kind);
    } catch {
      // never throw inside guard
    }
  };

  // 1. Catch unexpected app runtime errors (ignore external script / benign browser notices)
  window.addEventListener('error', (event) => {
    const err = event.error || event.message;
    if (isBenignRuntimeError(err)) return;
    if (event.filename && !event.filename.startsWith(window.location.origin)) return;
    event.preventDefault();
    safeRecover('error');
  });

  // 2. Catch genuine unhandled promise rejections (ignore benign media/abort rejections)
  window.addEventListener('unhandledrejection', (event) => {
    if (isBenignRuntimeError(event.reason)) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    safeRecover('rejection');
  });

  // 3. Guard against accidental hardware/gesture Back press while inside the scanner screen
  window.addEventListener('popstate', () => {
    try {
      if (!shouldInterceptBack || shouldInterceptBack()) {
        if (onWrongBackPress) onWrongBackPress();
      }
    } catch {
      // ignore
    }
  });
}
