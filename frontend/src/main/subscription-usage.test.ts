import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { geminiWindows, monthlyMuse, museCost } from "./subscription-usage";

it("uses only Gemini buckets and converts remaining fractions to usage", () => {
	const groups = [
		{ name: "Claude and GPT models", buckets: [{ window: "5h", remaining_fraction: 0 }] },
		{ name: "Gemini Models", buckets: [{ window: "weekly", remaining_fraction: 0.25 }, { window: "5h", remaining_fraction: 1 }, { window: "5h" }] },
	];
	expect(geminiWindows({ command: { data: { groups } } }).map(w => [w.durationMinutes, w.usedPercent])).toEqual([[10080, 75], [300, 0]]);
	expect(geminiWindows({})).toEqual([]);
});

it("prices cached tokens separately and honors the Ember context threshold", () => {
	expect(museCost("muse-spark-1.3-contributor", { input_tokens: 2e6, cached_tokens: 1e6, output_tokens: 1e6 })).toBeCloseTo(0.302);
	expect(museCost("muse-ember-1.0", { input_tokens: 200000, output_tokens: 0 })).toBeCloseTo(0.02);
	expect(museCost("muse-ember-1.0", { input_tokens: 200001, output_tokens: 0 })).toBeCloseTo(0.0600003);
	expect(museCost("unknown", { input_tokens: 1, output_tokens: 2 })).toBeNull();
});

it("counts each current-month model completion once across retained frames", async () => {
	const dir = await mkdtemp(join(tmpdir(), "ao-muse-"));
	try {
		const now = new Date(2024, 1, 3);
		const event = { kind: "model_completed", model: "muse-wonder-1.0", usage: { input_tokens: 1e6, output_tokens: 0 } };
		const frame = { id: "a", recorded_at: now.getTime() * 1000, payload: { event } };
		const frames = [frame, { children: [frame, { ...frame, id: "b" }] }, { ...frame, id: "c", recorded_at: new Date(2024, 0, 31).getTime() * 1000 }];
		await writeFile(join(dir, "session.jsonl"), frames.map(f => JSON.stringify(f)).join("\n"));
		expect(await monthlyMuse(dir, now)).toEqual({ usd: 8, partial: false });
	} finally {
		await rm(dir, { recursive: true });
	}
});
