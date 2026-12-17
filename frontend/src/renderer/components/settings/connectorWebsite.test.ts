import { describe, expect, it } from "vitest";
import { connectorWebsite } from "./connectorWebsite";

describe("connectorWebsite", () => {
	it.each([
		["Arena", "https://mcp.are.na", "https://are.na/"],
		["Workos", "https://mcp.workos.com/mcp", "https://workos.com/"],
		["Monday", undefined, "https://monday.com/"],
		["Chrome Devtools", undefined, "https://developer.chrome.com/"],
		["Paper", "http://127.0.0.1:29979", "https://paper.design/"],
		["Relayed", "https://mcp-proxy.anthropic.com", undefined],
		["Local", "http://localhost:3000", undefined],
		["Script", "npx -y some-server", undefined],
	])("finds the site of %s at %s", (name, address, website) => {
		expect(connectorWebsite(name, address)).toBe(website);
	});
});
