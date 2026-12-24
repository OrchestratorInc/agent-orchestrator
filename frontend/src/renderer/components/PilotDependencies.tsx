import dagre, { type GraphEdge, type Node } from "@dagrejs/dagre";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { canSplit, type PilotTask, type PlanChange } from "../../shared/pilot-tree";
import type { PlanTarget } from "./PilotPlan";
import { contextParts, dropdownParts, PrerequisitePicker, TaskMenuItems, type TaskCommand } from "./PilotDependencyMenu";
import { Ellipsis } from "./app-icons";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";

const width = 184, height = 84;

function flattenGroups(tasks: PilotTask[]): PilotTask[] {
	return tasks.flatMap(task => task.summary ? [task, ...flattenGroups(task.children ?? [])] : []);
}

function graphItems(tasks: PilotTask[]): PilotTask[] {
	return tasks.flatMap(task => task.summary ? graphItems(task.children ?? []) : [task]);
}

function members(task: PilotTask): PilotTask[] {
	return [task, ...(task.children ?? []).flatMap(members)];
}

// A split uses one node at this level. Edges across splits connect the groups.
export function dependencyLayout(tasks: PilotTask[]) {
	const items = graphItems(tasks);
	const groups = new Map(items.flatMap(task => members(task).map(member => [member.id, task.id] as const)));
	const graph = new dagre.graphlib.Graph().setGraph({ rankdir: "LR", ranksep: 62, nodesep: 18, marginx: 16, marginy: 14 });
	for (const task of items) graph.setNode(task.id, { width, height });
	for (const task of items) {
		for (const member of members(task)) {
			for (const id of member.dependencies ?? []) {
				const prerequisite = groups.get(id);
				if (prerequisite && prerequisite !== task.id) graph.setEdge(prerequisite, task.id, {});
			}
		}
	}
	if (items.length) dagre.layout(graph);
	return {
		nodes: items.map(task => ({ task, position: graph.node(task.id) as Node })),
		edges: graph.edges().map(edge => ({ ...edge, points: (graph.edge(edge) as GraphEdge).points })),
		size: graph.graph() as { width: number; height: number },
	};
}

type GraphProps = {
	tasks: PilotTask[]; actor: string; plan: (target: PlanTarget) => void;
	/** The whole tree, for the groups and the prerequisites that the menu offers. */
	tree: PilotTask[];
	/** Send one change to the queue and refresh the graph. */
	apply: (change: PlanChange, message: string) => void;
	archive: (task: PilotTask) => void;
	archiveAllowed: (id: string) => boolean;
};

export function DependencyGraph({ tasks, actor, plan, tree, apply, archive, archiveAllowed }: GraphProps) {
	const { t } = useTranslation();
	const [path, setPath] = useState<string[]>([]);
	const cluster = path.reduce<PilotTask | undefined>((parent, id, index) =>
		graphItems(index === 0 ? tasks : parent?.children ?? []).find(task => task.id === id), undefined);
	const { nodes, edges, size } = useMemo(() => dependencyLayout(cluster?.children ?? tasks), [cluster, tasks]);
	const [selected, select] = useState("");
	const [adding, setAdding] = useState<PilotTask>();
	const groups = useMemo(() => flattenGroups(tree), [tree]);

	function run(task: PilotTask, command: TaskCommand) {
		const change = { id: task.id, revision: task.revision, requestId: crypto.randomUUID() };
		switch (command.kind) {
			case "edit": case "approve": case "return": return plan({ edit: task });
			case "add": return setAdding(task);
			case "remove": return apply({ ...change, kind: "remove", prerequisite: command.prerequisite }, `${task.id} no longer waits for ${command.prerequisite}`);
			case "move": return apply({ ...change, kind: "move", parent: command.parent }, `${task.id} moved to ${command.parent ?? "the top level"}`);
			case "archive": case "restore": return archive(task);
		}
	}

	const [zoom, setZoom] = useState(1);
	const current = nodes.find(n => n.task.id === selected)?.task;
	if (!nodes.length) return tasks.length ? <p>No individual tasks in these groups.</p> : null;
	return <>
		<div className="pilot-graph-tools">
			{cluster && <button onClick={() => { setPath(path.slice(0, -1)); select(cluster.id); }}>{t("pilot.split.back")}</button>}
			<span>Prerequisite → Dependent</span>
			<button aria-label="Zoom out" disabled={zoom <= .5} onClick={() => setZoom(zoom - .25)}>−</button>
			<button aria-label="Reset zoom" onClick={() => setZoom(1)}>{zoom * 100}%</button>
			<button aria-label="Zoom in" disabled={zoom >= 1.5} onClick={() => setZoom(zoom + .25)}>+</button>
		</div>
		<div className="pilot-graph" aria-label="Task dependencies" role="region">
			<div style={{ position: "relative", ...size, zoom }}>
				<svg width={size.width} height={size.height} aria-hidden="true">
					<defs><marker id="pilot-arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10Z" fill="var(--pilot-accent)" /></marker></defs>
					{edges.map(({ v, w, points }) => <polyline key={v + w} points={points.map(p => p.x + "," + p.y).join(" ")}
						stroke="var(--pilot-accent)" strokeWidth="1.8" fill="none" opacity={current && v !== selected && w !== selected ? .22 : 1} markerEnd="url(#pilot-arrow)" />)}
				</svg>
				{nodes.map(({ task, position }) => {
					const menu = (parts: typeof dropdownParts) => <TaskMenuItems parts={parts} task={task} actor={actor}
						archiveAllowed={archiveAllowed(task.id)} groups={groups} run={command => run(task, command)} />;
					return <ContextMenu key={task.id}>
						<ContextMenuTrigger asChild>
							<div className="pilot-node" style={{ width, height, top: position.y - height / 2, left: position.x - width / 2 }}>
								<button className="pilot-node-main" title={task.title} aria-pressed={selected === task.id}
									onClick={() => select(selected === task.id ? "" : task.id)}>
									<span><small>{task.id} · {task.priority}</small><small className={task.state === "done" ? "pilot-green" : ""}>{task.state}</small></span>
									<strong>{task.title}</strong>
									{task.split && task.progress && <small>{t("pilot.split.progress", task.progress)}</small>}
								</button>
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<button className="pilot-node-menu" aria-label={"Actions for " + task.id}><Ellipsis width={14} /></button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">{menu(dropdownParts)}</DropdownMenuContent>
								</DropdownMenu>
							</div>
						</ContextMenuTrigger>
						<ContextMenuContent>{menu(contextParts)}</ContextMenuContent>
					</ContextMenu>;
				})}
			</div>
		</div>
		{current && <div className="pilot-graph-tools">
			<span>{current.id} · {current.title}<br />Depends on {current.dependencies?.join(", ") || "no tasks"}</span>
			{current.split && <button onClick={() => { setPath([...path, current.id]); select(""); }}>{t("pilot.split.show")}</button>}
			{canSplit(current, actor) && <button onClick={() => plan({ split: current })}>{t("pilot.split.action")}</button>}
		</div>}
		{adding && <PrerequisitePicker task={adding} tree={tree} close={() => setAdding(undefined)} pick={prerequisite => {
			apply({ kind: "add", prerequisite: prerequisite.id, id: adding.id, revision: adding.revision, requestId: crypto.randomUUID() },
				`${adding.id} now waits for ${prerequisite.id}`);
			setAdding(undefined);
		}} />}
	</>;
}
