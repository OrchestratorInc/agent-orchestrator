import type { ComponentType, ReactNode } from "react";

/** The control ids links in this package use. The host checks each against its registry at compile time. */
export type ExternalLinkTelemetryId = "board.issue_link" | "board.pr_link" | "board.pr_comments" | "inspector.pr_link";

export type ExternalLinkProps = {
	ariaLabel?: string;
	children: ReactNode;
	className?: string;
	href: string;
	/** The link goes to the target's comments rather than its top, for a host that opens it in place. */
	section?: "comments";
	stopPropagation?: boolean;
	/** A registered control id, rendered as `data-telemetry-id` so clicks on the link are counted. */
	telemetryId?: ExternalLinkTelemetryId;
	title?: string;
};

export type ExternalLinkComponent = ComponentType<ExternalLinkProps>;
