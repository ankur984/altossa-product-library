import { config } from "@/lib/config";

type FailureKind = "rate_limit" | "quota" | "auth" | "transient" | "model_output" | "other";

interface KeyState {
  key: string;
  cooldownUntil: number; // epoch ms; 0 means healthy
  failures: number;
}

const RATE_LIMIT_COOLDOWN_MS = 60_000;
const QUOTA_OR_AUTH_COOLDOWN_MS = 10 * 60_000;
const GENERIC_COOLDOWN_MS = 5_000;

export class GroqKeyManager {
  private states: KeyState[];
  private cursor = 0;

  constructor(keys: string[], startAt = 0) {
    if (keys.length === 0) {
      throw new Error("No Groq API keys configured (GROQ_API_KEY_<number>)");
    }
    this.states = keys.map((key) => ({ key, cooldownUntil: 0, failures: 0 }));
    this.cursor = startAt % keys.length;
  }

  size() {
    return this.states.length;
  }

  /** Round-robins across keys that are not currently cooling down. */
  acquire(): { key: string; index: number } {
    const now = Date.now();
    for (let step = 0; step < this.states.length; step++) {
      const idx = (this.cursor + step) % this.states.length;
      if (this.states[idx].cooldownUntil <= now) {
        this.cursor = (idx + 1) % this.states.length;
        return { key: this.states[idx].key, index: idx };
      }
    }
    let best = 0;
    for (let i = 1; i < this.states.length; i++) {
      if (this.states[i].cooldownUntil < this.states[best].cooldownUntil) best = i;
    }
    const retrySeconds = Math.ceil((this.states[best].cooldownUntil - now) / 1_000);
    throw new Error(`All configured Groq API keys are cooling down. Retry in ${retrySeconds} seconds.`);
  }

  reportSuccess(index: number) {
    const s = this.states[index];
    if (!s) return;
    s.failures = 0;
    s.cooldownUntil = 0;
  }

  reportFailure(index: number, kind: FailureKind, retryAfterMs?: number) {
    const s = this.states[index];
    // A malformed answer says nothing about the key.
    if (!s || kind === "model_output") return;
    s.failures += 1;
    const now = Date.now();
    if (kind === "rate_limit") {
      s.cooldownUntil = now + (retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS);
    } else if (kind === "quota" || kind === "auth") {
      s.cooldownUntil = now + QUOTA_OR_AUTH_COOLDOWN_MS;
    } else if (kind === "transient") {
      s.cooldownUntil = now + GENERIC_COOLDOWN_MS;
    } else {
      s.cooldownUntil = now + GENERIC_COOLDOWN_MS;
    }
  }

  /** Non-secret health snapshot, safe to log/expose. */
  stats() {
    const now = Date.now();
    return this.states.map((s, i) => ({
      index: i,
      healthy: s.cooldownUntil <= now,
      failures: s.failures,
      cooldownRemainingMs: Math.max(0, s.cooldownUntil - now),
    }));
  }
}

declare global {
  var __altossaGroqKeyManager: GroqKeyManager | undefined;
}

export function getGroqKeyManager(): GroqKeyManager {
  if (!global.__altossaGroqKeyManager) {
    // Each server instance starts elsewhere, so they do not all load the first key.
    global.__altossaGroqKeyManager = new GroqKeyManager(config.groq.keys, Math.floor(Math.random() * 10_000));
  }
  return global.__altossaGroqKeyManager;
}

export function classifyGroqError(err: unknown): FailureKind {
  const e = err as {
    statusCode?: number;
    status?: number;
    response?: { status?: number };
    message?: string;
  };
  const status = e?.statusCode ?? e?.status ?? e?.response?.status;
  const message = String(e?.message || "").toLowerCase();
  if (status === 429 || message.includes("rate limit")) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (message.includes("quota") || message.includes("insufficient")) return "quota";
  if (/failed to generate json|does not match the expected schema|failed_generation|no object generated/.test(message)) {
    return "model_output";
  }
  if ([408, 425, 500, 502, 503, 504].includes(status ?? 0) ||
    /econnreset|etimedout|fetch failed|network error|temporarily unavailable|service unavailable/i.test(message)) {
    return "transient";
  }
  return "other";
}

export function isGroqRequestTooLarge(err: unknown): boolean {
  const error = err as { statusCode?: number; status?: number; response?: { status?: number }; message?: string };
  const status = error?.statusCode ?? error?.status ?? error?.response?.status;
  const message = String(error?.message ?? "").toLowerCase();
  return status === 413 ||
    /request.{0,20}(?:too large|too big)|context length|maximum context|prompt.{0,20}too long|input.{0,20}too large|token limit/i.test(message);
}

export function groqRetryAfterMilliseconds(error: unknown): number | null {
  const candidate = error as {
    responseHeaders?: Record<string, string> | Headers;
    headers?: Record<string, string> | Headers;
  };
  const headers = candidate?.responseHeaders ?? candidate?.headers;
  const value = headers instanceof Headers
    ? headers.get("retry-after")
    : Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}
