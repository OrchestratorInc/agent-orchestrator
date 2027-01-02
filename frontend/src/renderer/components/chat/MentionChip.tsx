import { createContext, Fragment, useContext, type ComponentProps, type ReactNode } from "react";
import { splitByMentions } from "../../lib/cloud-mentions";
import { cn } from "../../lib/utils";
import { BotMascot } from "../bots/BotMascot";
import { useChatLinkWorkspaces } from "./ChatMarkdown";
import { PersonAvatar, TeamTile } from "../teams/TeamVisuals";

/**
 * Who reads the timeline, so a chip that names them, or a team that reached
 * them, is tinted. The chat surface of a shared Cloud session provides it.
 */
export interface MentionTint {
	userId?: string;
	teamIds?: ReadonlySet<string>;
}

export const MentionTintContext = createContext<MentionTint>({});

/**
 * A person or team named in text: their mark and name on a quiet pill. The
 * composer draws its chips this way, and a sent message draws its mentions
 * the same way, so a mention reads the same before and after sending. A chip
 * naming the reader (or a team that reached them) is tinted.
 */
export function MentionChip({ kind, name, look, tinted, className, ...props }: { kind: "person" | "team" | "bot"; name: string; look?: string; tinted?: boolean } & ComponentProps<"span">) {
	return (
		<span
			className={cn(
				"inline-flex h-5 max-w-full items-baseline gap-1 rounded pr-1.5 pl-0.5 text-control font-medium leading-5 whitespace-nowrap text-foreground",
				tinted ? "bg-accent-weak" : "bg-interactive-active",
				className,
			)}
			data-mention-chip={kind}
			data-mention-self={tinted ? "" : undefined}
			{...props}
		>
			{kind === "bot" ? <BotMascot color={look ?? ""} size="xs" className="self-center" />
				: kind === "person" ? <PersonAvatar name={name} size="xs" className="self-center" />
				: <TeamTile name={name} size="xs" className="self-center" />}
			<span className="min-w-0 overflow-clip text-ellipsis">{name}</span>
		</span>
	);
}

/** A sent orchestrator mention. Its look comes from the workspace list, which only these chips ask for. */
function OrchestratorMentionChip({ projectId, name }: { projectId: string; name: string }) {
	const workspaces = useChatLinkWorkspaces();
	return <MentionChip kind="bot" name={name} look={workspaces.find((workspace) => workspace.id === projectId)?.identity?.color} />;
}

/** Text with the people, teams and orchestrators it names drawn as chips; the rest as `renderText` draws it. */
export function MentionedText({ text, mentions, renderText }: {
	text: string;
	mentions: readonly { kind: "person" | "team" | "orchestrator"; id: string; name: string }[];
	renderText?: (text: string) => ReactNode;
}) {
	const tint = useContext(MentionTintContext);
	return splitByMentions(text, mentions).map((part, index) => typeof part === "string"
		? <Fragment key={index}>{renderText ? renderText(part) : part}</Fragment>
		: part.kind === "orchestrator" ? <OrchestratorMentionChip key={index} projectId={part.id} name={part.name} /> : (
			<MentionChip
				key={index}
				kind={part.kind}
				name={part.name}
				tinted={part.kind === "person" ? part.id === tint.userId : tint.teamIds?.has(part.id) === true}
			/>
		));
}
