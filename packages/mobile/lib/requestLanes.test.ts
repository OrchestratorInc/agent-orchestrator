import { describe, expect, it } from "vitest";
import { createRequestLanes, laneKey, requestPriority } from "./requestLanes";

const abortError = () => Object.assign(new Error("Request cancelled"), { name: "AbortError" });

describe("request lanes", () => {
	it("treats anything but a read as the user's action", () => {
		expect(requestPriority(undefined)).toBe("background");
		expect(requestPriority("get")).toBe("background");
		expect(requestPriority("HEAD")).toBe("background");
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(requestPriority(method)).toBe("action");
	});

	it("keeps one slot for an action, so a send never waits for a read already out", () => {
		const lanes = createRequestLanes(3);
		expect(lanes.take("m", "background")).not.toBeNull();
		expect(lanes.take("m", "background")).not.toBeNull();
		expect(lanes.take("m", "background")).toBeNull();
		expect(lanes.take("m", "action")).not.toBeNull();
		expect(lanes.take("m", "action")).toBeNull();
	});

	it("lets the limit out at once, then starts actions ahead of waiting reads, each in order", async () => {
		const lanes = createRequestLanes(2);
		const first = lanes.take("m", "action")!;
		const second = lanes.take("m", "action")!;
		expect(lanes.take("m", "action")).toBeNull();
		const order: string[] = [];
		const queue = (name: string, method: string) => lanes.wait("m", requestPriority(method), undefined, abortError).then((release) => { order.push(name); return release; });
		const readA = queue("read A", "GET");
		const readB = queue("read B", "GET");
		const send = queue("send", "POST");
		const steer = queue("steer", "POST");
		first();
		first(); // a second release of the same slot is ignored
		await Promise.resolve();
		expect(order).toEqual(["send"]);
		second();
		(await send)();
		(await steer)();
		(await readA)();
		(await readB)();
		expect(order).toEqual(["send", "steer", "read A", "read B"]);
		// An idle lane is let go, and starts fresh.
		expect(lanes.take("m", "action")).not.toBeNull();
	});

	it("never starts a waiter whose caller gave up, and does not let a later one jump the line", async () => {
		const lanes = createRequestLanes(1);
		const only = lanes.take("m", "background")!;
		const controller = new AbortController();
		const gaveUp = lanes.wait("m", "background", controller.signal, abortError);
		const next = lanes.wait("m", "background", undefined, abortError);
		controller.abort();
		await expect(gaveUp).rejects.toMatchObject({ name: "AbortError" });
		expect(lanes.take("m", "background")).toBeNull();
		only();
		(await next)();
		expect(lanes.take("m", "background")).not.toBeNull();
	});

	it("keeps each machine's lane to itself", () => {
		const lanes = createRequestLanes(1);
		expect(lanes.take("a", "background")).not.toBeNull();
		expect(lanes.take("a", "background")).toBeNull();
		expect(lanes.take("b", "background")).not.toBeNull();
	});

	it("counts a request held beside the queue without making it wait", () => {
		const lanes = createRequestLanes(3);
		const probe = lanes.hold("m");
		const refresh = lanes.hold("m");
		// Two out beside the queue: one read fits before the action's slot.
		expect(lanes.take("m", "background")).toBeNull();
		const send = lanes.take("m", "action");
		expect(send).not.toBeNull();
		// A hold goes out whatever the lane holds.
		const late = lanes.hold("m");
		late(); probe(); refresh(); send!();
		expect(lanes.take("m", "background")).not.toBeNull();
	});

	it("keys a lane by host name, as the native per-host limit counts", () => {
		expect(laneKey("http://10.0.2.2:3541/api/v1/sessions")).toBe("10.0.2.2");
		expect(laneKey("http://10.0.2.2:3542/api/v1/identity")).toBe("10.0.2.2");
		expect(laneKey("https://Mac.Tail1234.ts.net/api")).toBe("mac.tail1234.ts.net");
		expect(laneKey("http://[fe80::1]:3011/x")).toBe("[fe80::1]");
	});

	// A Setup, a device boot or a clone holds a native connection for minutes.
	// Each one running shrinks what the queue lets out, and only so many run that
	// a read and an action still get a connection: never more in flight than
	// the native stack runs.
	it("runs long requests only while a read and an action keep a connection", () => {
		const lanes = createRequestLanes(4);
		const setups = [lanes.take("m", "long"), lanes.take("m", "long")];
		expect(setups.every(Boolean)).toBe(true);
		expect(lanes.take("m", "long")).toBeNull();
		expect(lanes.take("m", "background")).not.toBeNull();
		expect(lanes.take("m", "background")).toBeNull();
		expect(lanes.take("m", "action")).not.toBeNull();
		expect(lanes.take("m", "action")).toBeNull();
		setups.forEach((release) => release!());
	});

	it("starts a waiting long request when another ends, and a waiting read when the room grows", async () => {
		const lanes = createRequestLanes(4);
		const first = lanes.take("m", "long")!;
		lanes.take("m", "long");
		lanes.take("m", "background");
		const order: string[] = [];
		void lanes.wait("m", "long", undefined, abortError).then(() => order.push("long"));
		void lanes.wait("m", "background", undefined, abortError).then(() => order.push("read"));
		await Promise.resolve();
		expect(order).toEqual([]);
		// The next long request takes the freed one's place; the read still waits.
		first();
		await Promise.resolve();
		expect(order).toEqual(["long"]);
	});

	it("never starts a long request whose caller gave up, nor lets it hold up reads", async () => {
		const lanes = createRequestLanes(4);
		const held = [lanes.take("m", "long")!, lanes.take("m", "long")!];
		const controller = new AbortController();
		const gaveUp = lanes.wait("m", "long", controller.signal, abortError);
		expect(lanes.take("m", "background")).not.toBeNull();
		controller.abort();
		await expect(gaveUp).rejects.toMatchObject({ name: "AbortError" });
		held.forEach((release) => release());
		expect(lanes.take("m", "long")).not.toBeNull();
	});

	// A message with images is the user's: it never waits behind Setups, but it
	// is counted, so reads and actions beside it keep to what the stack runs.
	it("starts an upload at once whatever long requests run, and counts it", () => {
		const lanes = createRequestLanes(4);
		lanes.take("m", "long");
		lanes.take("m", "long");
		expect(lanes.take("m", "long")).toBeNull();
		const upload = lanes.take("m", "upload");
		expect(upload).not.toBeNull();
		expect(lanes.take("m", "long")).toBeNull();
		expect(lanes.take("m", "background")).not.toBeNull();
		expect(lanes.take("m", "background")).toBeNull();
		expect(lanes.take("m", "action")).not.toBeNull();
		expect(lanes.take("m", "action")).toBeNull();
		upload!();
	});
});
