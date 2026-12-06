import { AppLink } from "./AppLink";
import type { ExternalLinkProps } from "@aoagents/product-ui";

export function ProductExternalLink({
	ariaLabel,
	children,
	section: _section,
	stopPropagation,
	telemetryId,
	...props
}: ExternalLinkProps) {
	return (
		<AppLink
			{...props}
			aria-label={ariaLabel}
			data-telemetry-id={telemetryId}
			onClick={stopPropagation ? (event) => event.stopPropagation() : undefined}
			onPointerDown={stopPropagation ? (event) => event.stopPropagation() : undefined}
			rel="noopener noreferrer"
			target="_blank"
		>
			{children}
		</AppLink>
	);
}
