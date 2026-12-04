import type { ComponentType, ReactNode } from "react";

export type ExternalLinkProps = {
	ariaLabel?: string;
	"data-ph-capture-attribute-ao_action"?: string;
	children: ReactNode;
	className?: string;
	href: string;
	/** The link goes to the target's comments rather than its top, for a host that opens it in place. */
	section?: "comments";
	stopPropagation?: boolean;
	title?: string;
};

export type ExternalLinkComponent = ComponentType<ExternalLinkProps>;
