import { boardTitle } from "../../../lib/board-tabs";
import { useFleetProjectWords } from "../../../lib/orchestrator/useProjectWords";
import { TabStack } from "../../../lib/TabStack";

export default function ProjectsTabLayout() {
	return <TabStack screen="projects" title={boardTitle("(projects)", useFleetProjectWords())} />;
}
