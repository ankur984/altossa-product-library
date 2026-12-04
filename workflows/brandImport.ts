// Runs a Brand Import on the server, one saved step at a time.
import { FatalError } from "workflow";
import { failBrandRun, runBrandJob } from "@/lib/brandJob";
import type { LibraryJob } from "@/lib/libraryJob";

export async function brandImportWorkflow(projectId: string, runId: string, first: LibraryJob) {
  "use workflow";
  try {
    let job: LibraryJob | null = first;
    while (job) job = await brandStep(projectId, runId, job);
  } catch (error) {
    await brandFailStep(projectId, runId, error instanceof Error ? error.message : String(error));
  }
}

async function brandStep(projectId: string, runId: string, job: LibraryJob): Promise<LibraryJob | null> {
  "use step";
  try {
    return await runBrandJob(projectId, runId, job);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("No individual product pages")) {
      throw new FatalError(error.message);
    }
    throw error;
  }
}

async function brandFailStep(projectId: string, runId: string, message: string) {
  "use step";
  await failBrandRun(projectId, runId, message);
}
