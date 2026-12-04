import { appendFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";

const appendQueues = new Map<string, Promise<void>>();

export function isServerlessBatchIntakeRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.VERCEL === "1" ||
    Boolean(env.AWS_LAMBDA_FUNCTION_NAME) ||
    Boolean(env.FUNCTIONS_WORKER_RUNTIME) ||
    Boolean(env.NETLIFY) ||
    Boolean(env.CF_PAGES);
}

export function batchIntakeDiagnosticFilePath(runId: string, root = process.cwd()): string {
  return path.join(root, "batch-intake-diagnostics", `${runId}.jsonl`);
}

export async function appendBatchIntakeDiagnosticFile(
  event: Record<string, unknown>,
  root = process.cwd(),
): Promise<string> {
  const runId = event.batch_intake_id;
  if (typeof runId !== "string" || !/^[0-9a-f-]{36}$/i.test(runId)) {
    throw new Error("Cannot write Batch Intake diagnostics without a valid run ID.");
  }
  const filePath = batchIntakeDiagnosticFilePath(runId, root);
  const line = `${JSON.stringify({
    ...event,
    logged_at: new Date().toISOString(),
  })}\n`;
  const previous = appendQueues.get(filePath) ?? Promise.resolve();
  const writing = previous.catch(() => undefined).then(async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    await appendFile(filePath, line, { encoding: "utf8", flag: "a" });
  });
  appendQueues.set(filePath, writing);
  try {
    await writing;
  } finally {
    if (appendQueues.get(filePath) === writing) appendQueues.delete(filePath);
  }
  return filePath;
}

export async function removeBatchIntakeDiagnosticFile(
  runId: string,
  root = process.cwd(),
): Promise<void> {
  await rm(batchIntakeDiagnosticFilePath(runId, root), { force: true });
}

