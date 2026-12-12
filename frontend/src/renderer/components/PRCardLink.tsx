import { createContext, useContext } from "react";
import type { ExternalLinkProps } from "@aoagents/product-ui";
import { isModifiedLinkClick } from "../lib/external-link-policy";
import type { UiControl } from "../lib/ui-usage-registry";
import { AppLink } from "./AppLink";
import { ProductExternalLink } from "./ProductExternalLink";
import type { PRTabSection } from "../lib/pr-tabs";

/** Maps a card link's href to the PR it opens in the app, when it is one of the card's PRs. */
export const CardPRLinkContext = createContext<((href: string) => ((section?: PRTabSection) => void) | undefined) | null>(null);

/** The card's links: its PRs open in the app's PR view when the card offers it, the rest in the browser. */
export function SessionCardLink(props: ExternalLinkProps) {
	const openFor = useContext(CardPRLinkContext);
	const open = openFor?.(props.href);
	if (!open) return <ProductExternalLink {...props} />;
	return (
		<AppLink
			aria-label={props.ariaLabel}
			className={props.className}
			data-telemetry-id={props.telemetryId satisfies UiControl | undefined}
			href={props.href}
			noHoverPreview
			onClick={(event) => {
				event.stopPropagation();
				// A modified click still goes to the browser, as on any other link.
				if (isModifiedLinkClick(event)) return;
				event.preventDefault();
				open(props.section);
			}}
			onPointerDown={(event) => event.stopPropagation()}
			rel="noopener noreferrer"
			target="_blank"
			title={props.title}
		>
			{props.children}
		</AppLink>
	);
}
