// A request that is safe to repeat: it gives up on a silent server and tries again.
export async function steadyFetch(
  url: string,
  init: RequestInit,
  { attempts = 3, timeoutMs = 15_000, pauseMs = 1_000 } = {},
): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (attempt >= attempts || ![502, 503, 504].includes(response.status)) return response;
    } catch {
      if (attempt >= attempts) throw new Error("Could not reach the server. Check your connection and try again.");
    }
    await new Promise((resolve) => setTimeout(resolve, attempt * pauseMs));
  }
}
