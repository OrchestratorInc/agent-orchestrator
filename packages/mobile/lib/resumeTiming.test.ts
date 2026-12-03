import { describe, expect, it, vi } from "vitest";
import { createResumeTimer } from "./resumeTiming";

function timer() {
	let now = 1_000;
	const capture = vi.fn();
	const resume = createResumeTimer({ now: () => now, capture });
	return { resume, capture, advance: (ms: number) => { now += ms; } };
}

describe("resume timing", () => {
	it("times a return to the app until the previous route is verified", () => {
		const { resume, capture, advance } = timer();
		resume.start("a", { awayMs: 42_400, hadPreviousRoute: true });
		advance(180);
		resume.connected("a", "previous", "tunnel");
		expect(capture).toHaveBeenCalledOnce();
		expect(capture).toHaveBeenCalledWith({
			outcome: "connected", route: "previous", endpoint_kind: "tunnel",
			duration_ms: 180, away_seconds: 42, had_previous_route: true,
		});
	});

	it("sends once per return: a later race verifying another route is not a second resume", () => {
		const { resume, capture, advance } = timer();
		resume.start("a", { awayMs: 5_000, hadPreviousRoute: true });
		advance(120);
		resume.connected("a", "previous", "lan");
		advance(900);
		resume.connected("a", "raced", "lan");
		resume.unreachable("a");
		expect(capture).toHaveBeenCalledOnce();
	});

	it("reports a check that settled without a route, and leaving before either", () => {
		const { resume, capture, advance } = timer();
		resume.start("a", { awayMs: 1_000, hadPreviousRoute: false });
		advance(15_200);
		resume.unreachable("a");
		expect(capture).toHaveBeenLastCalledWith({ outcome: "unreachable", duration_ms: 15_200, away_seconds: 1, had_previous_route: false });

		resume.start("a", { awayMs: 2_000, hadPreviousRoute: true });
		advance(700);
		resume.backgrounded();
		expect(capture).toHaveBeenLastCalledWith({ outcome: "backgrounded", duration_ms: 700, away_seconds: 2, had_previous_route: true });
		expect(capture).toHaveBeenCalledTimes(2);
	});

	it("ignores another machine's outcome, and drops a resume when the machine changes", () => {
		const { resume, capture } = timer();
		resume.start("a", { awayMs: 0, hadPreviousRoute: true });
		resume.connected("b", "raced", "lan");
		expect(capture).not.toHaveBeenCalled();
		resume.cancel();
		resume.connected("a", "raced", "lan");
		resume.backgrounded();
		expect(capture).not.toHaveBeenCalled();
	});

	it("leaves out an endpoint kind it does not know", () => {
		const { resume, capture } = timer();
		resume.start("a", { awayMs: 0, hadPreviousRoute: false });
		resume.connected("a", "raced", undefined);
		expect(capture.mock.calls[0][0]).not.toHaveProperty("endpoint_kind");
	});
});
