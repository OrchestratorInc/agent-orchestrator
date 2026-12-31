// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { BrowserAnnotationSubmitPayload } from "../../shared/browser-annotations";
import { annotationDelivery, annotationImages, noteAnnotationArrival, planAnnotationDelivery, reconcileAnnotationDelivery, type AnnotationDelivery } from "./annotation-delivery";

const batch = (...versions: string[]) =>
	({
		session: { annotations: versions.map((version) => ({ id: version.split("@")[0], updatedAt: version.split("@")[1] })), screenshots: [] },
	}) as unknown as BrowserAnnotationSubmitPayload;

const plan = (delivery: AnnotationDelivery, payload: BrowserAnnotationSubmitPayload) =>
	planAnnotationDelivery(delivery, payload, [], (arrived, continued) =>
		payload.session.annotations
			.map(({ id, updatedAt }) => `${id}@${updatedAt}`)
			.filter((version) => !arrived.has(version))
			.map((version) => ({ text: continued ? `continued ${version}` : version, delivers: { [version]: Infinity } })),
	);

describe("annotation delivery", () => {
	it.each([true, false])("checks a mixed part before replacing it after a lost response (accepted: %s)", async (accepted) => {
		const delivery = annotationDelivery(new Map(), "page");
		planAnnotationDelivery(delivery, batch("a@1", "b@1"), [], () => [
			{ text: "both", delivers: { "a@1": Infinity, "b@1": Infinity } },
		]);
		const head = delivery.pending[0]!;
		head.attempted = head.uncertain = true;
		const changed = batch("a@1", "b@2");
		await reconcileAnnotationDelivery(delivery, changed, async () => ({
			events: accepted ? [{ type: "chat.user_message", sequence: 1, createdAt: "", sessionId: "s", payload: { clientMessageId: head.key } }] : [],
			hasMore: false, nextAfter: 1,
		}), "org", "s");
		plan(delivery, changed);
		expect(delivery.pending.map(({ text }) => text)).toEqual(accepted ? ["b@2"] : ["a@1", "b@2"]);
	});

	it.each(["forward", "backward"])("finds accepted comments on the second %s history page", async (direction) => {
		const delivery = annotationDelivery(new Map(), "page");
		planAnnotationDelivery(delivery, batch("a@1", "b@1"), [], () => [
			{ text: "both", delivers: { "a@1": Infinity, "b@1": Infinity } },
		]);
		const head = delivery.pending[0]!;
		head.attempted = head.uncertain = true;
		const changed = batch("a@1", "b@2");
		let calls = 0;
		await reconcileAnnotationDelivery(delivery, changed, async (_org, _session, query) => {
			expect(query?.types).toBeUndefined();
			if (++calls === 1) {
				expect(query?.before).toBe(Number.MAX_SAFE_INTEGER);
				return direction === "forward"
					? { events: [], hasMore: true, nextAfter: 7 }
					: { events: [], hasMore: false, nextAfter: 0, hasOlder: true, nextBefore: 9 };
			}
			expect(query).toEqual(direction === "forward" ? { after: 7, limit: 500 } : { before: 9, limit: 500 });
			return {
				events: [{ type: "chat.user_message", sequence: 8, createdAt: "", sessionId: "s", payload: { clientMessageId: head.key } }],
				hasMore: false, nextAfter: 8,
			};
		}, "org", "s");
		plan(delivery, changed);
		expect(delivery.pending.map(({ text }) => text)).toEqual(["b@2"]);
	});

	it("keeps the failed last part's files and only stages new screenshots when a comment is added", () => {
		const delivery = annotationDelivery(new Map(), "page");
		const original = batch("a@1");
		const image = { mimeType: "image/png", data: "cG5n" };
		original.snapshot = image;
		original.session.screenshots = [{ ...image, id: "first", createdAt: "2026-09-10T12:00:00Z" }];
		planAnnotationDelivery(delivery, original, ["first", "snapshot"], () => [
			{ text: "part 1", delivers: { "a@1": 10 } },
			{ text: "part 2", delivers: { "a@1": Infinity } },
		], annotationImages(delivery, original).map(({ key }) => key));
		noteAnnotationArrival(delivery);
		delivery.pending[0]!.attempted = true;
		const grown = batch("a@1", "b@1");
		grown.snapshot = image;
		grown.session.screenshots = [...original.session.screenshots, { ...image, id: "second", createdAt: "2026-09-10T12:01:00Z" }];
		expect(annotationImages(delivery, grown)).toEqual([{ key: "screenshot:second", image }]);
		expect(delivery.pending[0]?.attachmentIds).toEqual(["first", "snapshot"]);
	});

	it("remembers a bounded number of finished pages, and every interrupted one", () => {
		const deliveries = new Map<string, AnnotationDelivery>();
		const interrupted = annotationDelivery(deliveries, "interrupted");
		plan(interrupted, batch("a@1"));
		for (let index = 0; index < 50; index += 1) annotationDelivery(deliveries, `page-${index}`);
		expect(deliveries.size).toBe(20);
		expect(annotationDelivery(deliveries, "interrupted")).toBe(interrupted);
		expect(deliveries.has("page-49")).toBe(true);
		expect(deliveries.has("page-0")).toBe(false);
	});

	it("keeps the waiting messages when the batch grew, and continues them when it lost one", () => {
		const grown = annotationDelivery(new Map(), "page");
		plan(grown, batch("a@1", "b@1", "c@1"));
		grown.pending[0]!.attempted = true;
		const waiting = [...grown.pending];
		plan(grown, batch("a@1", "b@1", "c@1", "d@1"));
		expect(grown.pending.slice(0, 3)).toEqual(waiting);
		expect(grown.pending.slice(3).map(({ text }) => text)).toEqual(["d@1"]);
		plan(grown, batch("a@1", "b@2", "c@1"));
		expect(grown.pending.map(({ text }) => text)).toEqual(["a@1", "continued b@2", "continued c@1"]);
	});

	it("does not call it a continuation when nothing of the batch may have arrived", () => {
		const delivery = annotationDelivery(new Map(), "page");
		plan(delivery, batch("a@1"));
		delivery.pending[0]!.attempted = true;
		plan(delivery, batch("a@2"));
		expect(delivery.pending.map(({ text }) => text)).toEqual(["a@2"]);
	});

	it("sends an edited comment again and forgets the version it replaced", () => {
		const delivery = annotationDelivery(new Map(), "page");
		plan(delivery, batch("a@1", "b@1"));
		noteAnnotationArrival(delivery);
		noteAnnotationArrival(delivery);
		plan(delivery, batch("a@2", "b@1"));
		expect(delivery.pending.map(({ text }) => text)).toEqual(["a@2"]);
		expect([...delivery.arrived.keys()]).toEqual(["b@1"]);
	});
});
