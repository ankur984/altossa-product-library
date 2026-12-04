import { createGroq } from "@ai-sdk/groq";
import type { LanguageModel } from "ai";
import { config } from "@/lib/config";
import {
  classifyGroqError,
  getGroqKeyManager,
  groqRetryAfterMilliseconds,
} from "./keyManager";

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * Runs `fn` against a healthy Groq-backed model, rotating to another key and
 * retrying on rate-limit/quota/auth failures. Tool calls inside `fn` (search,
 * add-product, etc.) must be safe to re-run, since a retry re-executes `fn`
 * from scratch with a fresh model instance.
 */
export async function withGroqRetry<T>(
  fn: (model: LanguageModel) => Promise<T>,
  modelId: string = config.groq.textModel
): Promise<T> {
  const manager = getGroqKeyManager();
  const attempts = Math.min(6, Math.max(2, manager.size() * 2));
  let malformed = 0;
  let lastErr: unknown;

  for (let i = 0; i < attempts; i++) {
    const { key, index } = manager.acquire();
    const provider = createGroq({ apiKey: key });
    try {
      const result = await fn(provider(modelId));
      manager.reportSuccess(index);
      return result;
    } catch (err) {
      lastErr = err;
      const kind = classifyGroqError(err);
      const retryAfter = groqRetryAfterMilliseconds(err);
      manager.reportFailure(index, kind, retryAfter ?? undefined);
      if (kind === "other") throw err; // not a key problem - don't burn through keys
      if (kind === "model_output" && ++malformed >= 3) throw err;
      if (i < attempts - 1 && (kind === "rate_limit" || kind === "transient")) {
        const backoff = Math.min(2_000, 250 * 2 ** i);
        // With several keys the next one is ready at once; waiting is only for a lone key.
        await delay(manager.size() > 1 ? 250 : Math.min(5_000, Math.max(backoff, retryAfter ?? 0)));
      }
    }
  }
  throw lastErr;
}

export function groqHealthSnapshot() {
  return getGroqKeyManager().stats();
}
