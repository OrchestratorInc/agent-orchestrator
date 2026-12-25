import { useMemo } from "react";
import { useAppSelector } from "../store";
import { orchestratorPresentation } from "../orchestrator/identity";
import type { ComposerBot } from "./botMentions";

/** The other orchestrators on this machine: whom a V2 orchestrator's chat can mention, and whose faces its answers wear. */
export function useComposerBots(projectId: string | undefined, enabled: boolean): readonly ComposerBot[] | undefined {
	const projects = useAppSelector((state) => state.projects);
	// As text, so a board read that changed none of them keeps the same list.
	const listed = JSON.stringify(!enabled ? [] : projects.flatMap((project): ComposerBot[] => {
		const shown = project.id === projectId ? undefined : orchestratorPresentation("v2", project.name, project.identity);
		return shown?.kind === "orchestrator" ? [{ projectId: project.id, name: shown.name, look: shown.look }] : [];
	}));
	return useMemo(() => {
		const bots = JSON.parse(listed) as ComposerBot[];
		return bots.length ? bots : undefined;
	}, [listed]);
}
