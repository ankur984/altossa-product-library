import { config } from "@/lib/config";

const BASE_URL = "https://api.tavily.com";
const TAVILY_REQUEST_TIMEOUT_MS = 30_000;

export interface TavilySearchResult {
  title: string;
  url: string;
  content: string;
  score: number;
  raw_content?: string | null;
}

export interface TavilySearchResponse {
  query: string;
  answer?: string;
  results: TavilySearchResult[];
  images?: string[];
}

export interface TavilyExtractResult {
  url: string;
  raw_content: string;
  images?: string[];
}

async function tavilyFetch<T>(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  if (!config.tavily.apiKey) {
    throw new Error("TAVILY_API_KEY is not configured");
  }
  const controller = new AbortController();
  const abortParent = () => controller.abort();
  if (signal?.aborted) throw new Error("Tavily request was cancelled.");
  signal?.addEventListener("abort", abortParent, { once: true });
  const timer = setTimeout(() => controller.abort(), TAVILY_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.tavily.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Tavily ${path} failed: ${res.status} ${text.slice(0, 300)}`);
    }
    return await res.json() as T;
  } catch (error) {
    if (signal?.aborted) throw new Error("Tavily request was cancelled.");
    if (controller.signal.aborted) {
      throw new Error(`Tavily ${path} timed out after ${TAVILY_REQUEST_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abortParent);
  }
}

export async function tavilySearch(
  query: string,
  opts: {
    maxResults?: number;
    includeImages?: boolean;
    searchDepth?: "basic" | "advanced";
    signal?: AbortSignal;
  } = {}
): Promise<TavilySearchResponse> {
  return tavilyFetch<TavilySearchResponse>("/search", {
    query,
    max_results: opts.maxResults ?? 8,
    include_images: opts.includeImages ?? true,
    search_depth: opts.searchDepth ?? "basic",
    include_answer: false,
  }, opts.signal);
}

export async function tavilyExtract(urls: string[], signal?: AbortSignal): Promise<TavilyExtractResult[]> {
  const res = await tavilyFetch<{ results: TavilyExtractResult[] }>("/extract", {
    urls,
    include_images: true,
  }, signal);
  return res.results ?? [];
}
