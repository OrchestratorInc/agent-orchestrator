import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { CloudUsage } from "../../hooks/useCloudTokenUsage";
import type { UsageReport } from "../../lib/usage-report";
import { CloudTokenUsage } from "./CloudTokenUsage";

const spend = vi.hoisted(() => vi.fn());
vi.mock("./UsageSpend", () => ({
	UsageSpend: (props: unknown) => {
		spend(props);
		return <p>Spend report</p>;
	},
}));

function usage(rows: UsageReport["rows"], requestsWithoutUsage = 0): CloudUsage {
	const report = {
		days: 7, timeZone: "UTC", resolution: "day", since: "2026-11-27T00:00:00Z", until: "2026-12-04T00:00:00Z",
		periods: [], rows, sessions: [],
	} as unknown as UsageReport;
	return { report, projectNames: new Map([["p-1", "web"]]), requestsWithoutUsage };
}

const row = { period: "2026-12-03", harness: "claude-code", model: "claude-opus-5-5", speed: "standard" } as unknown as UsageReport["rows"][number];

describe("CloudTokenUsage", () => {
	it("shows the Local view's report, chart and breakdowns for Cloud usage", () => {
		const onUnitChange = vi.fn();
		const cloud = usage([row], 2);
		render(<CloudTokenUsage usage={cloud} unit="cost" onUnitChange={onUnitChange} />);
		expect(screen.getByText("Spend report")).toBeInTheDocument();
		expect(spend).toHaveBeenLastCalledWith({ report: cloud.report, unit: "cost", onUnitChange, projectNames: cloud.projectNames });
		expect(screen.getByText("Responses without reported usage: 2")).toBeInTheDocument();
		expect(screen.getByText(/Cursor sessions aren't counted/)).toBeInTheDocument();
	});

	it("shows an empty state when no Cloud session used tokens", () => {
		spend.mockClear();
		render(<CloudTokenUsage usage={usage([])} unit="tokens" onUnitChange={vi.fn()} />);
		expect(screen.getByText("No Cloud usage in this period")).toBeInTheDocument();
		expect(screen.getByText(/Cursor sessions aren't counted/)).toBeInTheDocument();
		expect(screen.queryByText(/Responses without reported usage/)).not.toBeInTheDocument();
		expect(spend).not.toHaveBeenCalled();
	});
});
