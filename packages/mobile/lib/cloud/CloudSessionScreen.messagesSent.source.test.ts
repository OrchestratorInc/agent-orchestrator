import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./CloudSessionScreen.tsx", import.meta.url), "utf8");

// The Cloud chat has no screen test: this keeps its messages counted as a
// machine's chat counts them (messagesSent.ts), once each.
describe("messages sent from a Cloud chat", () => {
	it("counts each send, and each steer that is not a send", () => {
		expect(source).toMatch(/const send = useCallback\(\s*\(\.\.\.args: Parameters<typeof sendUntracked>\) => trackMessageSent\("chat", \(\) => sendUntracked\(\.\.\.args\)\)/);
		// A steer while another agent is picked goes out as a send, which counts it.
		expect(source).toContain("if (pendingSwitch) return send(text);");
		expect(source).toMatch(/return trackMessageSent\("chat", async \(\) => \{\s*await steerTurn\(/);
		expect(source.match(/trackMessageSent\(/g)).toHaveLength(2);
	});
});
