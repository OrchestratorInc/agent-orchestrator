import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const browser = readFileSync(fileURLToPath(new URL("../../app/cloud/browser.tsx", import.meta.url)), "utf8");

// A session in another of the person's organizations, or one shared from
// someone else's, opened its browser against the organization the phone works
// in. The browser finds the session's own organization, as its terminal does.
it("opens a Cloud session's browser in the session's own organization", () => {
	expect(browser).toContain("const orgId = useCloudSessionOrg(sessionId).orgId;");
	expect(browser).not.toContain("org?.id");
});
