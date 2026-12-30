import { canLoadLinkFavicon } from "../../lib/link-preload";
import { connectorPresets } from "./connectorCatalog";

// Servers run as a command or on this machine have no address that names their maker.
const LOCAL_SERVER_WEBSITES: Readonly<Record<string, string>> = {
	"chrome-devtools": "https://developer.chrome.com/",
	paper: "https://paper.design/",
};

/** The site whose icon stands for a tool server: mcp.linear.app/mcp is linear.app's. */
export function connectorWebsite(name: string, address?: string): string | undefined {
	const slug = name.trim().toLowerCase().replace(/\s+/g, "-");
	const known = address || connectorPresets.find((preset) => preset.id === slug)?.url;
	if (known && canLoadLinkFavicon(known)) {
		const labels = new URL(known).hostname.split(".");
		if (labels.length > 2 && (labels[0] === "mcp" || labels[0] === "api")) labels.shift();
		const host = labels.join(".");
		// Anthropic's hosts relay other services' servers, so their icon would be the wrong one.
		if (host !== "anthropic.com" && !host.endsWith(".anthropic.com")) return `https://${host}/`;
	}
	return Object.hasOwn(LOCAL_SERVER_WEBSITES, slug) ? LOCAL_SERVER_WEBSITES[slug] : undefined;
}
