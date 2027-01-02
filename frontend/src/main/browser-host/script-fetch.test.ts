// @vitest-environment node
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { scriptFetch } from "./script-fetch";

it("marks a script's request as a browser's, whatever the script sets and across redirects", async () => {
	const server = createServer((request, response) => {
		if (request.url === "/redirect") response.writeHead(302, { location: "/" }).end();
		else response.end(JSON.stringify(request.headers));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		for (const path of ["/", "/redirect"]) {
			const response = await scriptFetch(base + path, {
				headers: { Origin: "app://renderer", "sec-fetch-site": "", "X-Test": "kept" },
			});
			const sent = await response.json();
			expect(sent).toMatchObject({ "sec-fetch-site": "none", "x-test": "kept" });
			expect(sent).not.toHaveProperty("origin");
		}
	} finally {
		server.close();
	}
});
