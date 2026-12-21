import dagre, { type GraphEdge, type Node } from "@dagrejs/dagre";
import { useMemo, useState } from "react";
import { canPlan, type PilotTask } from "../../shared/pilot-tree";
import type { PlanTarget } from "./PilotPlan";

const width = 184, height = 84;

function leaves(tasks: PilotTask[]): PilotTask[] {
	return tasks.flatMap(task => task.summary ? leaves(task.children ?? []) : [task]);
}

// Use real prerequisite edges, never parent relationships. A shared prerequisite
// occupies one node even if several downstream tasks depend on it.
export function dependencyLayout(tasks: PilotTask[]) {
	const items = leaves(tasks);
	const graph = new dagre.graphlib.Graph().setGraph({ rankdir: "LR", ranksep: 62, nodesep: 18, marginx: 16, marginy: 14 });
	for (const task of items) graph.setNode(task.id, { width, height });
	for (const task of items) {
		for (const id of task.dependencies ?? []) {
			if (graph.hasNode(id)) graph.setEdge(id, task.id, {});
		}
	}
	if (items.length) dagre.layout(graph);
	return {
		nodes: items.map(task => ({ task, position: graph.node(task.id) as Node })),
		edges: graph.edges().map(edge => ({ ...edge, points: (graph.edge(edge) as GraphEdge).points })),
		size: graph.graph() as { width: number; height: number },
	};
}

export function DependencyGraph({ tasks, actor, plan }: { tasks: PilotTask[]; actor: string; plan: (target: PlanTarget) => void }) {
	const { nodes, edges, size } = useMemo(() => dependencyLayout(tasks), [tasks]);
	const [selected, select] = useState("");
	const [zoom, setZoom] = useState(1);
	const current = nodes.find(n => n.task.id === selected)?.task;
	if (!nodes.length) return tasks.length ? <p>No individual tasks in these groups.</p> : null;
	return <>
		<div className="pilot-graph-tools">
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
				{nodes.map(({ task, position }) => <button key={task.id} title={task.title} aria-pressed={selected === task.id}
					style={{ width, height, top: position.y - height / 2, left: position.x - width / 2 }}
					onClick={() => select(selected === task.id ? "" : task.id)}>
					<span><small>{task.id} · {task.priority}</small><small className={task.state === "done" ? "pilot-green" : ""}>{task.state}</small></span>
					<strong>{task.title}</strong>
				</button>)}
			</div>
		</div>
		{current && <div className="pilot-graph-tools">
			<span>{current.id} · {current.title}<br />Depends on {current.dependencies?.join(", ") || "no tasks"}</span>
			{canPlan(current, actor) && <button onClick={() => plan({ edit: current })}>Edit task</button>}
		</div>}
	</>;
}
