// Runs a Global Library import on the server, one saved step at a time, with no page open.
import { FatalError } from "workflow";
import { failLibraryRun, runLibraryJob } from "@/lib/library";
import type { LibraryJob } from "@/lib/libraryJob";

export async function libraryImportWorkflow(runId: string, first: LibraryJob) {
  "use workflow";
  try {
    let job: LibraryJob | null = first;
    while (job) job = await importStep(runId, job);
  } catch (error) {
    await failStep(runId, error instanceof Error ? error.message : String(error));
  }
}

async function importStep(runId: string, job: LibraryJob): Promise<LibraryJob | null> {
  "use step";
  try {
    return await runLibraryJob(runId, job);
  } catch (error) {
    // A site with no product pages will not grow them on a retry.
    if (error instanceof Error && error.message.startsWith("No individual product pages")) {
      throw new FatalError(error.message);
    }
    throw error;
  }
}

async function failStep(runId: string, message: string) {
  "use step";
  await failLibraryRun(runId, message);
}
