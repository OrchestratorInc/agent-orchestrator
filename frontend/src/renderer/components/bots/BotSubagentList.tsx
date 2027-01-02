import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "@aoagents/product-ui";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { elapsedLabel, StateGlyph, SubagentAvatar, useNow } from "../chat/SubagentTeam";
import { isUnfinished, subagentsToList, type SubagentEntry } from "../chat/subagent-team";
import { Pressable } from "../ui/pressable";
import { BOT_PANEL_LIST_LIMIT, ShowMoreRow } from "./ShowMoreRow";

/** The subagents an orchestrator started, listed like the workers above them. */
export function BotSubagentList({ subagents, onOpen }: { subagents: readonly SubagentEntry[]; onOpen: (id: string) => void }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const rows = useMemo(() => subagentsToList(subagents), [subagents]);
	const now = useNow(rows.some(isUnfinished));
	return (
		<ul className="flex flex-col divide-y divide-border overflow-hidden rounded-xl bg-card" aria-label={t("inspector.subagents")}>
			{(expanded ? rows : rows.slice(0, BOT_PANEL_LIST_LIMIT)).map((agent) => {
				const elapsed = elapsedLabel(agent, now);
				return (
					<li key={agent.id}>
						<Pressable
							className={cn(NAV_ROW_HIGHLIGHT_HOST_CLASS, "relative flex min-h-10 w-full min-w-0 items-center gap-2.5 px-3 text-sm focus-visible:ring-2 focus-visible:ring-ring/60")}
							onClick={() => onOpen(agent.id)}
						>
							<NavRowHighlight />
							<span className="relative flex shrink-0"><SubagentAvatar harness={agent.harness} state={agent.state} centered /></span>
							<span className="relative min-w-0 flex-1 truncate text-foreground">{agent.title}</span>
							<span className="relative flex shrink-0 items-center gap-2.5">
								{agent.state === "done" ? <span className="text-caption text-passive">{t("chat.subagent.state.done")}</span> : <StateGlyph state={agent.state} />}
								{elapsed ? <span className="text-caption tabular-nums text-passive">{elapsed}</span> : null}
							</span>
						</Pressable>
					</li>
				);
			})}
			{rows.length > BOT_PANEL_LIST_LIMIT ? <ShowMoreRow expanded={expanded} onToggle={() => setExpanded((open) => !open)} /> : null}
		</ul>
	);
}
