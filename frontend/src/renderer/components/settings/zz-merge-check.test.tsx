import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { AgentModelCombobox } from "./AgentModelCombobox";

const models = [
	{ id: "claude-4.6-opus", label: "Claude Opus 4.6", isDefault: true, efforts: ["high", "max"], defaultEffort: "high" },
	{ id: "claude-4.6-opus-thinking", label: "Claude Opus 4.6 Thinking", efforts: ["high", "max"], defaultEffort: "high" },
];
it.each(["direct", "configured"])("keeps Max when re-picked, source %s", async (catalogSource) => {
	const onEffortChange = vi.fn();
	const onEffortReset = vi.fn();
	const onChange = vi.fn();
	const props = { "aria-label": "Worker model", agentId: "cursor", models, effortModels: models, effortPlacement: "chip" as const, catalogLoaded: true, catalogSource, catalogCustomEndpoint: catalogSource === "configured", preserveDefaultSelection: true, onChange, tuning: { effort: "max", onEffortChange, onEffortReset, roleLabel: "Worker" } };
	const view = render(<AgentModelCombobox {...props} value="claude-4.6-opus-thinking" />);
	const trigger = screen.getByRole("button", { name: "Worker model" });
	expect(trigger).toHaveTextContent("Max");
	expect(screen.queryByRole("button", { name: "Worker Effort" })).toBeNull();
	await userEvent.click(trigger);
	expect(screen.queryByText(/Unverified/)).toBeNull();
	await userEvent.click(screen.getAllByRole("menuitemradio", { name: /Claude Opus 4.6/ })[0]);
	expect(onChange).toHaveBeenCalledWith("claude-4.6-opus-thinking-max");
	view.rerender(<AgentModelCombobox {...props} value="claude-4.6-opus-thinking-max" />);
	expect(onEffortChange).not.toHaveBeenCalled();
	expect(onEffortReset).not.toHaveBeenCalled();
});
