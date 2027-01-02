import { useLinkPreview } from "../../hooks/useLinkPreview";
import { isLocalOnly } from "../../lib/local-only";
import { cn } from "@/lib/utils";
import { LinkFavicon } from "../LinkPreviewCard";
import { connectorIconPaths } from "./connectorIcons";
import { connectorWebsite } from "./connectorWebsite";

/** A tool server's brand mark, else its website's icon, else its initial. */
export function ConnectorIcon({ presetId, name, address, className }: { presetId?: string; name: string; address?: string; className?: string }) {
	const path = presetId ? connectorIconPaths[presetId] : undefined;
	const website = path ? undefined : connectorWebsite(name, address);
	const site = useLinkPreview(website ?? "", Boolean(website));
	if (path) {
		return (
			<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={cn("size-icon-md shrink-0 text-settings-label", className)}>
				<path d={path} />
			</svg>
		);
	}
	const initial = (
		<span aria-hidden="true" className={cn("flex size-icon-md shrink-0 items-center justify-center rounded-sm bg-foreground/10 text-caption font-medium leading-none text-settings-label", className)}>
			{name.trim().charAt(0).toUpperCase()}
		</span>
	);
	if (!website) return initial;
	// A site that refuses the lookup usually still serves the conventional icon.
	const faviconUrl = site.data?.faviconUrl ?? (site.isError && !isLocalOnly() ? `${website}favicon.ico` : undefined);
	return <LinkFavicon faviconUrl={faviconUrl} faviconDarkUrl={site.data?.faviconDarkUrl} fallback={initial} className={cn("size-icon-md shrink-0", className)} />;
}
