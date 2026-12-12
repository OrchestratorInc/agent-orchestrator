import { CircleAlert, GitMerge, GitPullRequest, QuestionMark } from "@/components/app-icons";
import type { SessionRowMarker } from "../lib/session-presentation";
import { cn } from "../lib/utils";

const SPINNER_SPOKES = [0, 1, 2, 3, 4, 5, 6, 7] as const;

export const SESSION_MARKER_ICONS = {
	input: { Icon: QuestionMark, tone: "text-status-in-review" },
	attention: { Icon: CircleAlert, tone: "text-destructive" },
	ready: { Icon: GitPullRequest, tone: "text-status-ready" },
	review: { Icon: CircleAlert, tone: "text-status-in-review" },
	merged: { Icon: GitMerge, tone: "text-status-merged" },
} as const satisfies Record<SessionRowMarker, { Icon: unknown; tone: string }>;

export function SessionMarkerIcon({ marker, popped, onPopEnd, ...rest }: {
	marker: SessionRowMarker;
	popped?: boolean;
	onPopEnd?: () => void;
} & Record<`data-${string}`, string | undefined>) {
	const { Icon, tone } = SESSION_MARKER_ICONS[marker];
	return (
		<Icon
			className={cn("-mx-0.5 size-icon-xs", tone, popped && "session-marker-pop")}
			data-session-marker={marker}
			onAnimationEnd={onPopEnd}
			{...rest}
		/>
	);
}

export function SessionActivityGlyph({ state, ...rest }: {
	state: "working" | "fixing_ci" | "unread" | "read";
} & Record<`data-${string}`, string | undefined>) {
	if (state === "working" || state === "fixing_ci") {
		return (
			<span
				className={cn(
					"session-spinner -mx-0.5 size-icon-xs",
					state === "fixing_ci" ? "text-status-validating" : "text-status-working",
				)}
				{...rest}
			>
				{SPINNER_SPOKES.map((spoke) => (
					<span key={spoke} />
				))}
			</span>
		);
	}
	return (
		<span className="-mx-0.5 inline-flex size-3 items-center justify-center" {...rest}>
			<span
				className={cn(
					"size-2 rounded-full",
					state === "unread" ? "bg-muted-foreground/60" : "border border-muted-foreground/60",
				)}
				data-session-unread={state === "unread" ? "" : undefined}
			/>
		</span>
	);
}
