import { CircleAlert, Clock, GitMerge, GitPullRequest, QuestionMark } from "@/components/app-icons";
import type { SessionRowMarker } from "../lib/session-presentation";
import { cn } from "../lib/utils";
import { Spinner } from "./ui/spinner";

export const SESSION_MARKER_ICONS = {
	input: { Icon: QuestionMark, tone: "text-status-in-review" },
	quiet: { Icon: Clock, tone: "text-warning" },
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

let workingRowObserver: IntersectionObserver | undefined;

export function observeWorkingRow(node: HTMLSpanElement | null) {
	if (!node || typeof IntersectionObserver === "undefined") return;
	const row = node.closest("[data-session-row]");
	if (!row) return;
	const margin = { rootMargin: "180px 0px", scrollMargin: "180px 0px" };
	workingRowObserver ??= new IntersectionObserver((entries) => {
		for (const { target, isIntersecting } of entries) {
			if (target.querySelector("[data-session-spinner], .sidebar-title-shimmer")) {
				target.toggleAttribute("data-working-offscreen", !isIntersecting);
			}
		}
	}, margin);
	workingRowObserver.observe(row);
	return () => {
		const hasOther = Array.from(row.querySelectorAll("[data-session-spinner], .sidebar-title-shimmer")).some((el) => el !== node);
		if (!hasOther) {
			workingRowObserver?.unobserve(row);
			row.removeAttribute("data-working-offscreen");
		}
	};
}

export function SessionActivityGlyph({ state, ...rest }: {
	state: "working" | "fixing_ci" | "unread" | "read";
} & Record<`data-${string}`, string | undefined>) {
	if (state === "working" || state === "fixing_ci") {
		return (
			<Spinner
				ref={rest["data-session-spinner"] !== undefined ? observeWorkingRow : undefined}
				className={cn(
					"-mx-0.5 size-icon-xs",
					state === "fixing_ci" ? "text-status-validating" : "text-status-working",
				)}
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
