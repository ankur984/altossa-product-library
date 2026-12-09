import { SimulatedIncidentOverlay } from "@/components/SimulatedIncidentOverlay";
import { ProjectSelectionScreen } from "@/components/project/ProjectSelectionScreen";

export default function Home() {
  return (
    <>
      <ProjectSelectionScreen />
      <SimulatedIncidentOverlay />
    </>
  );
}
