import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { components } from "../../../api/schema";
import { EffortPicker } from "./EffortPicker";
import { ModelTuningControls } from "./ModelTuningControls";

type Model = components["schemas"]["AgentModelInfo"];

const models: Model[] = [
	{
		id: "capable",
		label: "Capable",
		isDefault: true,
		efforts: ["default", "low", "high"],
		defaultEffort: "low",
	},
	{ id: "plain", label: "Plain", efforts: ["low"] },
];

describe("ModelTuningControls", () => {
	it("shows the reported effort without saving it until selected", async () => {
		const onEffortChange = vi.fn();
		render(
			<ModelTuningControls
				models={models}
				model="capable"
				effort=""
				onEffortChange={onEffortChange}
				variant="settings"
				roleLabel="Worker"
			/>,
		);

		const effort = screen.getByRole("button", { name: "Worker Effort" });
		expect(effort).toHaveTextContent("Low");
		expect(onEffortChange).not.toHaveBeenCalled();
		await userEvent.click(effort);
		expect(screen.queryByRole("menuitem", { name: "Provider default" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "default" })).not.toBeInTheDocument();
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "High" }));
		expect(onEffortChange).toHaveBeenCalledWith("high");
	});

	it("clears incompatible dependent selections when the model changes", () => {
		const onEffortChange = vi.fn();
		const view = render(
			<ModelTuningControls
				models={models}
				model="capable"
				effort="high"
				onEffortChange={onEffortChange}
				variant="composer"
			/>,
		);
		view.rerender(
			<ModelTuningControls
				models={models}
				model="plain"
				effort="high"
				onEffortChange={onEffortChange}
				variant="composer"
			/>,
		);

		expect(onEffortChange).toHaveBeenCalledWith("");
	});

	it("warns and marks unsupported saved values invalid until corrected", () => {
		const onValidityChange = vi.fn();
		render(
			<ModelTuningControls
				models={models}
				model="plain"
				effort="high"
				onEffortChange={vi.fn()}
				onValidityChange={onValidityChange}
				variant="settings"
				roleLabel="Reviewer"
			/>,
		);

		expect(screen.getByRole("alert")).toHaveTextContent("Reviewer model tuning is no longer supported");
		expect(onValidityChange).toHaveBeenCalledWith(false);
	});
	it("keeps the effort control and saved choice when capability metadata is missing", async () => {
		const change = vi.fn();
		const validity = vi.fn();
		const view = render(<ModelTuningControls models={models} model="capable" effort="high" onEffortChange={change} onValidityChange={validity} variant="composer" />);
		view.rerender(<ModelTuningControls models={[...models, { id: "unknown", label: "Unknown" }]} model="unknown" effort="high" onEffortChange={change} onValidityChange={validity} variant="composer" />);
		expect(change).not.toHaveBeenCalled();
		expect(validity).toHaveBeenLastCalledWith(true);
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		expect(screen.queryByText("Effort options have not been reported for this model.")).not.toBeInTheDocument();
		expect(screen.queryByText("High (unavailable)")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Clear effort" }));
		expect(change).toHaveBeenLastCalledWith("");
	});

	it("keeps a visible reset control for a model with confirmed empty effort choices", async () => {
		const change = vi.fn();
		const validity = vi.fn();
		render(<ModelTuningControls models={[{ id: "plain", label: "Plain", efforts: [] }]} model="plain" effort="high" onEffortChange={change} onValidityChange={validity} variant="settings" />);
		expect(validity).toHaveBeenLastCalledWith(false);
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		expect(screen.queryByText("This model does not support an effort setting.")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Clear effort" }));
		expect(change).toHaveBeenLastCalledWith("");
	});

	it("falls back to unverified low/medium/high and custom entry for a configured gateway", async () => {
		const change = vi.fn();
		const validity = vi.fn();
		const parentSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
		render(
			<form onSubmit={parentSubmit}>
				<ModelTuningControls models={[{ id: "glm-5", label: "GLM 5" }]} model="glm-5" effort="high" catalogSource="configured" agentId="hermes" onEffortChange={change} onValidityChange={validity} variant="settings" />
			</form>,
		);
		expect(validity).toHaveBeenLastCalledWith(true);
		const trigger = screen.getByRole("button", { name: "Effort" });
		expect(trigger).not.toHaveTextContent("unverified");
		await userEvent.click(trigger);
		expect(screen.getByText("Unverified — provider did not report effort levels")).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Medium" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "High" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Custom effort…" }));
		expect(screen.getByPlaceholderText("Custom effort…")).toHaveFocus();
		await userEvent.type(screen.getByPlaceholderText("Custom effort…"), "max");
		await userEvent.click(screen.getByRole("button", { name: "Apply" }));
		expect(change).toHaveBeenLastCalledWith("max");
		expect(parentSubmit).not.toHaveBeenCalled();
	});

	it("does not guess efforts for a listed model whose catalog reports none", () => {
		render(<ModelTuningControls models={[{ id: "plain", label: "Plain" }]} model="plain" effort="" onEffortChange={vi.fn()} variant="composer" />);
		expect(screen.queryByRole("button", { name: "Effort" })).not.toBeInTheDocument();
	});

	it("resets an effort carried onto a model the catalog does not list", () => {
		const change = vi.fn();
		const view = render(<ModelTuningControls models={models} model="capable" effort="high" onEffortChange={change} variant="composer" />);
		view.rerender(<ModelTuningControls models={models} model="custom" effort="high" onEffortChange={change} variant="composer" />);
		expect(change).toHaveBeenCalledWith("");
	});

	it("waits for the catalog before guessing efforts, while keeping a saved effort visible", () => {
		const change = vi.fn();
		const validity = vi.fn();
		const view = render(<ModelTuningControls models={undefined} model="capable" effort="" onEffortChange={change} onValidityChange={validity} variant="composer" />);
		expect(screen.queryByRole("button", { name: "Effort" })).not.toBeInTheDocument();
		view.rerender(<ModelTuningControls models={undefined} model="capable" effort="high" onEffortChange={change} onValidityChange={validity} variant="composer" />);
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		expect(change).not.toHaveBeenCalled();
		expect(validity).toHaveBeenLastCalledWith(true);
		view.rerender(<ModelTuningControls models={models} model="custom" effort="high" onEffortChange={change} onValidityChange={validity} variant="composer" />);
		expect(screen.getByRole("button", { name: "Effort" })).toBeInTheDocument();
	});

	it("does not guess unverified efforts when no model is chosen", () => {
		render(<ModelTuningControls models={[]} model="" effort="" onEffortChange={vi.fn()} variant="composer" />);
		expect(screen.queryByRole("button", { name: "Effort" })).not.toBeInTheDocument();
	});

	it("does not guess unverified efforts for harnesses without effort support", () => {
		render(<ModelTuningControls models={models} model="custom" effort="" agentId="gemini" onEffortChange={vi.fn()} variant="composer" />);
		expect(screen.queryByRole("button", { name: "Effort" })).not.toBeInTheDocument();
	});

	it("falls back to unverified effort choices for an unlisted custom model with lenient validation", async () => {
		const validity = vi.fn();
		render(<ModelTuningControls models={models} model="custom" effort="high" agentId="codex" onEffortChange={vi.fn()} onValidityChange={validity} variant="composer" />);
		expect(validity).toHaveBeenLastCalledWith(true);
		const trigger = screen.getByRole("button", { name: "Effort" });
		expect(trigger).not.toHaveTextContent("unverified");
		await userEvent.click(trigger);
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Medium" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "High" })).toBeInTheDocument();
	});

	it.each([{ reset: "", expected: "" }, { reset: null, expected: "high" }])("selects the reported effort default with reset=$reset", async ({ reset, expected }) => {
		const change = vi.fn();
		render(<EffortPicker value="" choices={[{ value: "low" }, { value: "high" }]} defaultEffort="high" defaultValue={reset} onChange={change} />);
		const trigger = screen.getByRole("button", { name: "Effort" });
		expect(trigger).toHaveTextContent("High");
		expect(trigger).not.toHaveTextContent("default");
		await userEvent.click(trigger);
		expect(screen.queryByRole("menuitemradio", { name: "Default" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		expect(change).toHaveBeenCalledWith(expected);
	});

});
