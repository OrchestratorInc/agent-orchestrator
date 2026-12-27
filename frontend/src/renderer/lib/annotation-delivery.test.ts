import { describe, expect, it } from "vitest";
import type { BrowserAnnotationSubmitPayload } from "../../shared/browser-annotations";
import { annotationDelivery, noteAnnotationArrival, planAnnotationDelivery, type AnnotationDelivery } from "./annotation-delivery";

const batch = (...versions: string[]) =>
	({
		session: { annotations: versions.map((version) => ({ id: version.split("@")[0], updatedAt: version.split("@")[1] })), screenshots: [] },
	}) as unknown as BrowserAnnotationSubmitPayload;

const plan = (delivery: AnnotationDelivery, payload: BrowserAnnotationSubmitPayload) =>
	planAnnotationDelivery(delivery, payload, [], (arrived) =>
		payload.session.annotations
			.map(({ id, updatedAt }) => `${id}@${updatedAt}`)
			.filter((version) => !arrived.has(version))
			.map((version) => ({ text: version, delivers: { [version]: Infinity } })),
	);

describe("annotation delivery", () => {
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
