import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { loadEnvConfig } from "@next/env";
import { createClient } from "@supabase/supabase-js";

function safeUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:access[_-]?token|api[_-]?key|auth|authorization|key|password|session|signature|token)$/i.test(key)) {
        url.searchParams.set(key, "[redacted]");
      }
    }
    url.hash = "";
    return url.toString().slice(0, 1000);
  } catch {
    return String(value).slice(0, 1000);
  }
}

function safeError(value) {
  return String(value ?? "")
    .replace(/\bauthorization\b(\s*[:=]\s*)(?:bearer\s+)?[^\s"'&,;]+/gi, "authorization$1[redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret|token)\b(\s*[:=]\s*)(["']?)[^\s"'&,;]+/gi, "$1$2[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => safeUrl(url) ?? "[redacted URL]")
    .slice(0, 2000);
}

const runId = process.argv[2];
if (!runId || !/^[0-9a-f-]{36}$/i.test(runId)) {
  throw new Error("Usage: npm run diagnostics:sync -- <batch-intake-run-id>");
}

loadEnvConfig(process.cwd());
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl || !serviceRoleKey) {
  throw new Error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the local environment.");
}

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false },
});
const outputDirectory = path.join(process.cwd(), "batch-intake-diagnostics");
const outputPath = path.join(outputDirectory, `${runId}.jsonl`);
const existingKeys = new Set();
if (existsSync(outputPath)) {
  const contents = await readFile(outputPath, "utf8");
  for (const line of contents.split(/\r?\n/)) {
    if (!line) continue;
    try {
      const event = JSON.parse(line);
      if (typeof event.event_key === "string") existingKeys.add(event.event_key);
    } catch {
      throw new Error(`The local diagnostics file contains an invalid JSON line: ${outputPath}`);
    }
  }
}

const pageSize = 1_000;
let offset = 0;
let appended = 0;
for (;;) {
  const { data, error } = await supabase
    .from("batch_intake_diagnostics")
    .select("id, event_key, batch_intake_id, brand_job_id, item_id, source_url, stage, status, started_at, finished_at, duration_ms, retry_count, progress, error, details, created_at")
    .eq("batch_intake_id", runId)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .range(offset, offset + pageSize - 1);
  if (error) throw new Error(`Could not read persisted diagnostics: ${error.message}`);
  const rows = data ?? [];
  for (const row of rows) {
    if (existingKeys.has(row.event_key)) continue;
    const event = {
      batch_intake_id: row.batch_intake_id,
      brand_job_id: row.brand_job_id,
      item_id: row.item_id,
      source_url: safeUrl(row.source_url),
      stage: String(row.stage).slice(0, 80),
      status: String(row.status).slice(0, 32),
      started_at: row.started_at,
      finished_at: row.finished_at,
      duration_ms: row.duration_ms,
      retry_count: row.retry_count,
      progress: row.progress ?? {},
      error: row.error ? safeError(row.error) : null,
      details: row.details ?? {},
      id: row.id,
      event_key: row.event_key,
      created_at: row.created_at,
      logged_at: new Date().toISOString(),
    };
    await mkdir(outputDirectory, { recursive: true });
    await appendFile(outputPath, `${JSON.stringify(event)}\n`, { encoding: "utf8", flag: "a" });
    existingKeys.add(row.event_key);
    appended += 1;
  }
  if (rows.length < pageSize) break;
  offset += rows.length;
}

process.stdout.write(`Synced ${appended} event(s) to ${outputPath}\n`);
