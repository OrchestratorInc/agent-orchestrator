import type { ComponentType, ReactNode } from "react";

export type ExternalLinkProps = {
	ariaLabel?: string;
	children: ReactNode;
	className?: string;
	href: string;
	/** The link goes to the target's comments rather than its top, for a host that opens it in place. */
	section?: "comments";
	stopPropagation?: boolean;
	/** A registered control id, rendered as `data-telemetry-id` so clicks on the link are counted. */
	telemetryId?: string;
	title?: string;
};

export type ExternalLinkComponent = ComponentType<ExternalLinkProps>;
