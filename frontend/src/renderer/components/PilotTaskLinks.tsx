import { useQuery } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import type { PilotTask, PilotTaskPR } from "../../shared/pilot-tree";
import { aoBridge } from "../lib/bridge";
import { queueHost } from "./PilotRoles";
import { ProductExternalLink } from "./ProductExternalLink";

export const PilotTaskNavigation = createContext<((project: string, task: PilotTask) => void) | null>(null);

export function usePilotTaskTree(project: string, enabled = true) {
	return useQuery({
		queryKey: ["pilot-tree", project], queryFn: () => aoBridge.remotes.taskTree(project),
		enabled, retry: false, refetchInterval: 10000,
	});
}

function linkedTasks(tasks: PilotTask[], match: (link: PilotTaskPR) => boolean): PilotTask[] {
	return tasks.flatMap(task => [
		...(task.pull_requests?.some(link => link.task_id === task.id && match(link)) ? [task] : []),
		...linkedTasks(task.children ?? [], match),
	]);
}

function prURLKey(url: string): string {
	const trimmed = url.replace(/\/$/, "");
	return /^https:\/\/(?:www\.)?github\.com\//i.test(trimmed) ?
		trimmed.toLowerCase().replace("https://www.github.com/", "https://github.com/") : trimmed;
}

export function PilotTasksForPR({ project, url, session, host }: {
	project?: string; url?: string; session?: string; host?: string;
}) {
	const openTask = useContext(PilotTaskNavigation);
	const { data } = usePilotTaskTree(project ?? "", !!project && !!openTask && !!(url || session));
	if (!project || !openTask || !data) return null;
	const tasks = linkedTasks(data.tasks, link => url ?
		prURLKey(link.url) === prURLKey(url) : link.session === session && link.host === queueHost(host));
	if (!tasks.length) return null;
	return <div className="pilot-task-links">
		{tasks.map(task => <button key={task.id} type="button" className="text-xs underline underline-offset-2"
			onClick={() => openTask(project, task)}>{task.id} · {task.title}</button>)}
	</div>;
}

export function PilotTaskPRs({ task }: { task: PilotTask }) {
	const { t } = useTranslation();
	const requests = [...new Map(task.pull_requests?.map(pr => [pr.url, pr])).values()];
	if (!requests.length) return null;
	return <ul className="pilot-task-links">
		{requests.map(pr => <li key={pr.url}>
			<ProductExternalLink className="underline underline-offset-2" href={pr.url}>{pr.repository} #{pr.number}</ProductExternalLink>
			<small>{pr.state === "unknown" ? t("pr.fact.unknown") : t(`pr.tab.state.${pr.state}`)} · {pr.ci === "unknown" ?
				t("pr.card.checksUnknown") : t(`pr.ci.${pr.ci}`)}</small>
		</li>)}
	</ul>;
}
