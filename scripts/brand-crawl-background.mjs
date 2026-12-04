import { mkdir, appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const brandUrl = arg("url");
const projectId = arg("project");
const baseUrl = (arg("base") || "http://localhost:3004").replace(/\/$/, "");
const retryFailed = arg("retry") === "true";
if (!brandUrl || !projectId) {
  console.error("Usage: npm run crawl:brand -- --url https://brand.example --project PROJECT_UUID [--base http://localhost:3004] [--retry true]");
  process.exit(2);
}

const runId = arg("run-id") || randomUUID();
const outputDirectory = join(process.cwd(), "diagnostics");
await mkdir(outputDirectory, { recursive: true });
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
const safeBrand = new URL(brandUrl).hostname.replace(/^www\./, "").replace(/[^a-z0-9.-]+/gi, "-");
const eventFile = join(outputDirectory, `${stamp}_${safeBrand}_${runId}.jsonl`);
const summaryFile = join(outputDirectory, `${stamp}_${safeBrand}_${runId}.summary.json`);

console.log(`Starting local Brand Import crawl for ${brandUrl}`);
console.log(`Run ID: ${runId}`);
console.log(`Events: ${eventFile}`);

let activeRunId = arg("run-id") || undefined;
let lastEvent = null;
let step = 0;

while (true) {
  step++;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 300_000);
  let response;
  try {
    response = await fetch(`${baseUrl}/api/brand-catalogue`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        brandUrl,
        projectId,
        runId: activeRunId,
        retryFailed,
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Brand Import request failed (${response.status}): ${text}`);
  }
  if (!response.body) throw new Error("Brand Import stream returned no response body.");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let streamDone = false;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) {
        boundary = buffer.indexOf("\n\n");
        continue;
      }
      const event = JSON.parse(dataLine.slice(6));
      lastEvent = event;
      await appendFile(eventFile, `${JSON.stringify({ timestamp: new Date().toISOString(), step, event })}\n`);
      if (typeof event.runId === "string") activeRunId = event.runId;
      if (event.type === "done") {
        streamDone = true;
        if (event.hasMore) {
          console.log(`Continuation needed: processed ${event.processed}/${event.total}; continuing batch.`);
        }
      }
      if (event.type === "error") {
        console.error(`Crawl error: ${event.message}`);
      }
      boundary = buffer.indexOf("\n\n");
    }
  }

  if (!streamDone) {
    await writeFile(summaryFile, JSON.stringify({
      runId: activeRunId,
      brandUrl,
      projectId,
      outcome: "stream_closed_before_done",
      lastEvent,
      recordedAt: new Date().toISOString(),
    }, null, 2));
    throw new Error("The crawl stream closed before a done event. Summary saved.");
  }
  if (!lastEvent?.hasMore) break;
  await new Promise((resolve) => setTimeout(resolve, 400));
}

await writeFile(summaryFile, JSON.stringify({
  runId: activeRunId,
  brandUrl,
  projectId,
  outcome: "complete",
  lastEvent,
  recordedAt: new Date().toISOString(),
}, null, 2));
console.log(`Crawl complete: ${JSON.stringify(lastEvent)}`);
console.log(`Summary: ${summaryFile}`);
