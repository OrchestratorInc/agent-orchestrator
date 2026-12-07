import { CircleAlert, GitMerge, GitPullRequest, GitPullRequestDraft, LoaderCircle, QuestionMark } from "@/components/app-icons";
import type { SessionRowMarker } from "../lib/session-presentation";
import { cn } from "../lib/utils";

// The icons a row or a collapsed project can show, plus the working
// spinner. 12px with a -2px side margin, so the slot is the 8px the old dot used.
// Each state has its own glyph, so colour is never the only difference: an
// amber question mark is the agent asking you something, a red alert is
// something to fix (CI, conflicts, changes requested), an amber dotted-branch
// pull request is awaiting review, a green pull request is ready to merge, and
// a muted purple merge is merged. A question is not an error, so it never takes
// the red. A row's blue spinner (working) and its dot are drawn by
// SessionActivityGlyph.
export const SESSION_MARKER_ICONS = {
	input: { Icon: QuestionMark, tone: "text-status-in-review" },
	attention: { Icon: CircleAlert, tone: "text-destructive" },
	ready: { Icon: GitPullRequest, tone: "text-status-ready" },
	review: { Icon: GitPullRequestDraft, tone: "text-status-in-review" },
	// Done, so it sits a step below the colours that ask something of you.
	merged: { Icon: GitMerge, tone: "text-status-merged opacity-70" },
} as const satisfies Record<SessionRowMarker, { Icon: unknown; tone: string }>;

export function SessionMarkerIcon({ marker, popped, onPopEnd, ...rest }: {
	marker: SessionRowMarker;
	popped?: boolean;
	onPopEnd?: () => void;
} & Record<`data-${string}`, string | undefined>) {
	const { Icon, tone } = SESSION_MARKER_ICONS[marker];
	return (
		<Icon
			className={cn("-mx-0.5 size-3", tone, popped && "session-marker-pop")}
			data-session-marker={marker}
			onAnimationEnd={onPopEnd}
			{...rest}
		/>
	);
}

// The spinner and the dot: a blue spinner while the agent works, a filled grey
// dot for a session that changed since the user last opened it, a hollow grey
// ring otherwise.
export function SessionActivityGlyph({ state, ...rest }: {
	state: "working" | "unread" | "read";
} & Record<`data-${string}`, string | undefined>) {
	if (state === "working") {
		return (
			<LoaderCircle
				className="-mx-0.5 size-3 animate-spin text-status-working motion-reduce:animate-none"
				{...rest}
			/>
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
