import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { BrowserViewHost, BrowserViewHostOptions } from "./browser-host/types";
import type { ScriptResult } from "./browser-host/script-engine-contract";
import { createBrowserScripts } from "./browser-scripts";

const FORM = `<!doctype html><title>Orders</title>
	<label>Search <input id="q"></label><button onclick="found.textContent = 'Found ' + q.value">Find</button><p id="found"></p>`;

/** Runs the engine an official build ships, in the real Browser panel. */
export async function testBrowserScripts(
	createHost: (options: Pick<BrowserViewHostOptions, "browserScripts">) => BrowserViewHost,
): Promise<void> {
	const scripts = createBrowserScripts({
		engineDir: process.env.AO_BROWSER_ENGINE_PATH || path.resolve("browser-engine"),
		onByDefault: true,
		daemonBaseUrl: () => null,
		onGuideChange: () => undefined,
	});
	const settings = { browserScripts: true, browserCookieValues: "never" } as const;
	await scripts.apply(settings);
	if (!(await scripts.state()).available) {
		assert.notEqual(process.env.AO_REQUIRE_BROWSER_ENGINE, "1", "the browser engine is missing");
		process.stdout.write("browser scripts integration skipped: the engine is not in this checkout\n");
		return;
	}
	const server = createServer((_request, response) => response.setHeader("content-type", "text/html").end(FORM));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
	const host = createHost({ browserScripts: scripts });
	const run = (code: string) => host.execute("scripts", "run", { code, timeoutMs: 20_000 }) as Promise<ScriptResult>;
	try {
		await host.execute("scripts", "open", { url });
		const worked = await run(`
			const before = await snapshot(page);
			await page.getByLabel("Search").fill("A-1042");
			await page.ref(before.tree.match(/button "Find".*?ref=(\\w+)/)[1]).click();
			console.log(await page.locator("#found").innerText());
			display(await page.screenshot());
			const second = await openTab(${JSON.stringify(`${url}second`)});
			console.log(tabs.length, second.url());
			await closeTab(second);
			console.log(tabs.length);
		`);
		assert.equal(worked.error?.message, undefined, worked.output);
		assert.equal(worked.output, `Found A-1042\n2 ${url}second\n1`);
		assert.equal(worked.images?.length, 1);

		const stopped = assert.rejects(run("await sleep(15000)"), /turned browser scripts off/);
		await new Promise((resolve) => setTimeout(resolve, 500));
		await scripts.apply({ ...settings, browserScripts: false });
		await stopped;
		process.stdout.write("browser scripts integration passed\n");
	} finally {
		host.destroyAll();
		server.close();
		server.closeAllConnections();
	}
}
