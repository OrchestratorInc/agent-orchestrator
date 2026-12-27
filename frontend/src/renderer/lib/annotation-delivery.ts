import {
	annotationVersion,
	type BrowserAnnotationMessage,
	type BrowserAnnotationSubmitPayload,
} from "../../shared/browser-annotations";

type PendingAnnotationMessage = BrowserAnnotationMessage & { key: string; attachmentIds: string[]; attempted?: true };

/** How far a page's annotations have come, across retries and submitting the batch again with more in it. */
export type AnnotationDelivery = {
	/** By annotation version, how much of its comment arrived. */
	arrived: Map<string, number>;
	pending: PendingAnnotationMessage[];
	/** The batch pending was made for. */
	batch?: string;
	/** Settles when the send now using this delivery ends. */
	turn?: Promise<void>;
};

const MAX_DELIVERIES = 20;

/** The delivery of the page's annotations; only the latest finished ones are remembered. */
export function annotationDelivery(deliveries: Map<string, AnnotationDelivery>, place: string): AnnotationDelivery {
	const delivery = deliveries.get(place) ?? { arrived: new Map(), pending: [] };
	deliveries.delete(place);
	deliveries.set(place, delivery);
	for (const [other, { pending }] of deliveries) {
		if (deliveries.size <= MAX_DELIVERIES) break;
		if (other !== place && pending.length === 0) deliveries.delete(other);
	}
	return delivery;
}

const versionsOf = (payload: BrowserAnnotationSubmitPayload): string[] => payload.session.annotations.map(annotationVersion);

export function annotationBatch(payload: BrowserAnnotationSubmitPayload): string {
	return JSON.stringify([versionsOf(payload), payload.session.screenshots.length]);
}

/**
 * Makes the messages for what of the batch has not arrived. One already tried may
 * have arrived all the same, so it goes again as it was, under its own key.
 */
export function planAnnotationDelivery(
	delivery: AnnotationDelivery,
	payload: BrowserAnnotationSubmitPayload,
	attachmentIds: string[],
	format: (arrived: ReadonlyMap<string, number>) => BrowserAnnotationMessage[],
): void {
	const versions = new Set(versionsOf(payload));
	const tried = delivery.pending.filter(({ attempted, delivers }) => attempted && Object.keys(delivers).every((version) => versions.has(version)));
	for (const version of delivery.arrived.keys()) if (!versions.has(version)) delivery.arrived.delete(version);
	const covered = new Map([...delivery.arrived, ...tried.flatMap(({ delivers }) => Object.entries(delivers))]);
	const rest = format(covered);
	delivery.pending = [
		...tried,
		...rest.map((message, index) => ({
			...message,
			key: crypto.randomUUID(),
			attachmentIds: index === rest.length - 1 ? attachmentIds : [],
		})),
	];
	delivery.batch = annotationBatch(payload);
}

export function noteAnnotationArrival(delivery: AnnotationDelivery): void {
	const message = delivery.pending.shift();
	for (const [version, end] of Object.entries(message?.delivers ?? {})) delivery.arrived.set(version, end);
}

/** Whether both are the same page's batch, as it was and as it is now. */
export function isSameAnnotationBatch(next: BrowserAnnotationSubmitPayload, queued: BrowserAnnotationSubmitPayload): boolean {
	if (next.tabId !== queued.tabId || next.pageKey !== queued.pageKey) return false;
	const ids = new Set(next.session.annotations.map(({ id }) => id));
	return queued.session.annotations.some(({ id }) => ids.has(id));
}
