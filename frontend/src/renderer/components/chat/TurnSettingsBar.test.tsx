import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApprovalMode, ChatConfigOption } from "../../types/conversation";
import type { PickerSource } from "./AgentSwitchPicker";
import { OptionMenu, OptionMenuContent, OptionMenuTrigger } from "../ui/option-menu";
import { ComposerModeItems, hasProviderPermissionMode, TurnSettingsBar } from "./TurnSettingsBar";

// The agent picker is tested on its own; here only what it is given matters.
const agentPicker = vi.hoisted(() => ({ current: undefined as PickerSource | undefined, autoCompact: undefined as { kind: string } | undefined }));
vi.mock("./AgentSwitchPicker", async (original) => ({
	...await original<typeof import("./AgentSwitchPicker")>(),
	AgentModelPicker: ({ current, autoCompact }: { current: PickerSource; autoCompact?: { kind: string } }) => {
		agentPicker.current = current;
		agentPicker.autoCompact = autoCompact;
		return null;
	},
}));

const OPTIONS: ChatConfigOption[] = [
	{
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: "opus",
		choices: [
			{ value: "opus", name: "Opus 5" },
			{ value: "sonnet", name: "Sonnet 5" },
		],
	},
	{
		id: "effort",
		name: "Effort",
		category: "thought_level",
		type: "select",
		currentValue: "high",
		choices: [{ value: "high", name: "High" }],
	},
	{
		id: "mode",
		name: "Permission mode",
		category: "mode",
		type: "select",
		currentValue: "bypass",
		choices: [
			{ value: "plan", name: "Plan Mode" },
			{ value: "manual", name: "Manual" },
			{ value: "bypass", name: "Bypass Permissions" },
		],
	},
	{
		id: "fast",
		name: "Fast mode",
		type: "boolean",
		currentBoolean: false,
		choices: [],
	},
	{
		id: "agent",
		name: "Agent",
		type: "select",
		currentValue: "reviewer",
		choices: [{ value: "reviewer", name: "Code reviewer" }],
	},
];

describe.each(["native", "ACP submenu", "ACP standalone"] as const)("%s model search", (path) => {
	function setup(count = 100) {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const onComposerClick = vi.fn();
		const models = Array.from({ length: count }, (_, index) => ({
			id: `provider-${index % 2}/model-${index}`,
			displayName: `Model ${index}`,
			default: index === 0,
			efforts: ["high"],
		}));
		const modelOption: ChatConfigOption = {
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: models[0].id,
			choices: models.map((model, index) => ({
				value: model.id,
				name: model.displayName,
				group: `provider-${index % 2}`,
				groupName: `Provider ${index % 2}`,
			})),
		};
		render(
			<div onClick={onComposerClick}>
				<TurnSettingsBar
					models={path === "native" ? models : []}
					settings={{ model: models[0].id, reasoningEffort: "high", approvalMode: "accept-edits" }}
					onChange={path === "native" ? onChange : undefined}
					configOptions={path === "native" ? undefined : path === "ACP submenu" ? [modelOption, OPTIONS[1]] : [modelOption]}
					onChangeConfigOption={path === "native" ? undefined : onChange}
				/>
			</div>,
		);
		const open = async () => {
			const trigger = screen.getByRole("button", {
				name: path === "ACP standalone" ? "Model" : "Model and reasoning effort for the next turn",
			});
			const alreadyOpen = trigger.getAttribute("aria-expanded") === "true";
			if (!alreadyOpen) await user.click(trigger);
			if (path !== "ACP standalone") await user.keyboard(alreadyOpen ? "{ArrowRight}" : "{ArrowDown}{ArrowRight}");
		};
		return { user, onChange, onComposerClick, open };
	}

	it.each([9, 10])("shows search only for catalogs with at least 10 models (%i)", async (count) => {
		const { open } = setup(count);
		await open();
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(count);
		if (count === 10) {
			expect(screen.getByRole("searchbox", { name: "Search models" })).toBeInTheDocument();
			expect(screen.queryByText("Showing 10 of 10 matching models", { exact: true })).not.toBeInTheDocument();
		} else {
			expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		}
	});

	it("searches the full catalog by model name and preserves selection semantics", async () => {
		const { user, onChange, onComposerClick, open } = setup();
		await open();
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(100);
		expect(screen.getByRole("menuitemradio", { name: "Model 0" })).toHaveAttribute("aria-checked", "true");
		const search = screen.getByRole("searchbox", { name: "Search models" });
		onComposerClick.mockClear();
		await user.type(search, "  MODEL 99  ");
		expect(search).toHaveFocus();
		expect(onComposerClick).not.toHaveBeenCalled();
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		await user.click(screen.getByRole("menuitemradio", { name: "Model 99" }));
		if (path === "native") {
			expect(onChange).toHaveBeenCalledWith({ model: "provider-1/model-99", reasoningEffort: undefined, approvalMode: "accept-edits" });
		} else {
			expect(onChange).toHaveBeenCalledWith("model", { value: "provider-1/model-99" });
		}
		expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		expect(screen.queryAllByRole("menu")).toHaveLength(path === "ACP standalone" ? 0 : 1);
		await open();
		expect(screen.getByRole("searchbox")).toHaveValue("");
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(100);
	});

	it("matches model names and supports keyboard selection", async () => {
		const { user, onChange, open } = setup();
		await open();
		if (path === "ACP standalone") {
			await user.keyboard("{Escape}{Enter}");
		}
		const search = screen.getByRole("searchbox", { name: "Search models" });
		expect(search).toHaveFocus();
		await user.keyboard("Model 99");
		expect(search).toHaveValue("Model 99");
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		expect(screen.getByRole("menuitemradio", { name: "Model 99" })).toHaveAttribute(
			"data-search-active",
			"true",
		);
		await user.keyboard("{Enter}");
		expect(onChange).toHaveBeenCalledOnce();
	});

	it("does not change models when Enter is pressed before searching", async () => {
		const { user, onChange, open } = setup();
		await open();
		if (path === "ACP standalone") {
			await user.keyboard("{Escape}{Enter}");
		}
		const search = screen.getByRole("searchbox", { name: "Search models" });
		expect(search).toHaveFocus();
		await user.keyboard("{Enter}");
		expect(onChange).not.toHaveBeenCalled();
	});

	it.each(["ArrowUp", "Shift+Tab"])("returns to the query with %s so it can be refined", async (key) => {
		const { user, open } = setup();
		await open();
		const search = screen.getByRole("searchbox", { name: "Search models" });
		await user.type(search, "Model");
		const results = screen.getAllByRole("menuitemradio");
		await user.keyboard("{ArrowDown}{ArrowDown}");
		expect(results[1]).toHaveFocus();
		if (key === "ArrowUp") {
			await user.keyboard("{ArrowUp}");
			expect(results[0]).toHaveFocus();
			await user.keyboard("{ArrowUp}");
		} else {
			await user.tab({ shift: true });
		}
		expect(search).toHaveFocus();
		expect(search).toHaveValue("Model");
		await user.keyboard(" 99");
		expect(search).toHaveValue("Model 99");
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		await user.keyboard("{ArrowDown}");
		expect(screen.getByRole("menuitemradio", { name: "Model 99" })).toHaveFocus();
	});

	it("narrows the query when typing on a focused result instead of jumping rows", async () => {
		const { user, open } = setup();
		await open();
		const search = screen.getByRole("searchbox", { name: "Search models" });
		await user.type(search, "Model 9");
		await user.keyboard("{ArrowDown}");
		expect(screen.getAllByRole("menuitemradio")[0]).toHaveFocus();
		await user.keyboard("9");
		expect(search).toHaveFocus();
		expect(search).toHaveValue("Model 99");
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
	});

	it("routes Backspace from a focused result back to the search query", async () => {
		const { user, open } = setup();
		await open();
		const search = screen.getByRole("searchbox", { name: "Search models" });
		await user.type(search, "Model 99");
		await user.keyboard("{ArrowDown}{Backspace}");
		expect(search).toHaveFocus();
		expect(search).toHaveValue("Model 9");
	});

	it("keeps Space as the select key on a focused result", async () => {
		const { user, onChange, open } = setup();
		await open();
		const search = screen.getByRole("searchbox", { name: "Search models" });
		await user.type(search, "Model 99");
		await user.keyboard("{ArrowDown}");
		expect(screen.getByRole("menuitemradio", { name: "Model 99" })).toHaveFocus();
		await user.keyboard(" ");
		expect(onChange).toHaveBeenCalledOnce();
		expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
	});

	it.each(["ArrowUp", "ArrowDown"])("keeps %s available for input-method candidate selection", async (key) => {
		const { user, onChange, open } = setup();
		await open();
		const search = screen.getByRole("searchbox", { name: "Search models" });
		await user.click(search);
		fireEvent.compositionStart(search);
		expect(fireEvent.keyDown(search, { key, isComposing: true })).toBe(true);
		expect(search).toHaveFocus();
		expect(onChange).not.toHaveBeenCalled();
		fireEvent.compositionEnd(search);
		await user.keyboard("{ArrowDown}");
		expect(screen.getByRole("menuitemradio", { name: "Model 0" })).toHaveFocus();
	});

	it("filters models and restores all models after clearing or dismissing search", async () => {
		const { user, open } = setup();
		await open();
		const search = screen.getByRole("searchbox", { name: "Search models" });
		await user.type(search, "Model 99");
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		expect(screen.queryByRole("menuitemradio", { name: "Model 0" })).not.toBeInTheDocument();
		if (path !== "native") expect(screen.getByText("Provider 1")).toBeInTheDocument();
		await user.clear(search);
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(100);
		await user.type(search, "zzzz-no-such-model");
		expect(screen.getByText("No matching models.")).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		expect(screen.queryAllByRole("menu")).toHaveLength(0);
		await open();
		expect(screen.getByRole("searchbox")).toHaveValue("");
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(100);
	});
});

it.each(["native", "ACP config"] as const)(
	"omits the repeated Claude prefix from %s chat model labels",
	async (source) => {
		const user = userEvent.setup();
		const models = [
			{ id: "claude-sonnet-4-5", displayName: "Claude Sonnet 4.5", default: true },
			{ id: "claude-opus-4-7", displayName: "Claude Opus 4.7", default: false },
		];
		const configOption: ChatConfigOption = {
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: models[0].id,
			choices: models.map((model) => ({ value: model.id, name: model.displayName })),
		};
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={source === "native" ? models : []}
				settings={{ model: models[0].id }}
				onChange={source === "native" ? vi.fn() : undefined}
				configOptions={source === "ACP config" ? [configOption] : undefined}
				onChangeConfigOption={source === "ACP config" ? vi.fn() : undefined}
			/>,
		);

		const picker = screen.getByRole("button", {
			name: source === "native" ? "Model and reasoning effort for the next turn" : "Model",
		});
		expect(picker).toHaveTextContent("Sonnet 4.5");
		expect(picker).not.toHaveTextContent("Claude");
		await user.click(picker);
		if (source === "native") await user.keyboard("{ArrowDown}{ArrowRight}");
		expect(screen.getByRole("menuitemradio", { name: "Sonnet 4.5" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Opus 4.7" })).toBeInTheDocument();
		expect(screen.queryByText(/^Claude /)).not.toBeInTheDocument();
	},
);

it("keeps the Claude model menu open when expanding Other models, without an agent-model row", async () => {
	const user = userEvent.setup();
	const choices = [
		{ value: "default", name: "Default (recommended)", description: "Sonnet 5.5" },
		{ value: "claude-fable-5-1", name: "Fable 5.1" },
		{ value: "claude-opus-5-5", name: "Opus 5.5" },
		{ value: "claude-sonnet-5-5", name: "Sonnet 5.5" },
		{ value: "claude-haiku-4-5", name: "Haiku 4.5" },
		{ value: "claude-opus-4-1", name: "Opus 4.1" },
		{ value: "claude-sonnet-4", name: "Sonnet 4" },
		...Array.from({ length: 6 }, (_, index) => ({ value: `claude-opus-4-${index + 2}`, name: `Opus 4.${index + 2}` })),
	];
	const composerClick = vi.fn();
	render(
		// Stands in for the composer, which focuses its editor on clicks that bubble out of the menu.
		<div onClick={composerClick}>
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{}}
				onChangeConfigOption={vi.fn()}
				configOptions={[{ id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-sonnet-5-5", choices }]}
			/>
		</div>,
	);
	await user.click(screen.getByRole("button", { name: "Model" }));
	expect(screen.queryByRole("menuitemradio", { name: /agent model/i })).not.toBeInTheDocument();
	composerClick.mockClear();
	await user.click(screen.getByRole("menuitem", { name: /Other models/ }));
	expect(composerClick).not.toHaveBeenCalled();
	expect(screen.getByRole("menuitemradio", { name: "Opus 4.1" })).toBeInTheDocument();
	await user.click(screen.getByRole("menuitem", { name: /Other models/ }));
	expect(screen.queryByRole("menuitemradio", { name: "Opus 4.1" })).not.toBeInTheDocument();
	expect(screen.getByRole("menuitem", { name: /Other models/ })).toBeInTheDocument();
});

describe("TurnSettingsBar unset model", () => {
	it("names what no chosen model means instead of asking for one", () => {
		const models = [{ id: "gpt-a", displayName: "GPT A", default: false }];
		const { rerender } = render(<TurnSettingsBar models={models} settings={{}} onChange={vi.fn()} />);
		expect(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" })).toHaveTextContent("Choose a model");
		rerender(<TurnSettingsBar models={models} settings={{}} onChange={vi.fn()} unsetModelLabel="Project or agent default" />);
		expect(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" })).toHaveTextContent("Project or agent default");
		rerender(<TurnSettingsBar models={models} settings={{ model: "gpt-a" }} onChange={vi.fn()} unsetModelLabel="Project or agent default" />);
		expect(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" })).toHaveTextContent("GPT A");
	});
});

describe("ACP session config options", () => {
	it("hides a mode with only an implicit default choice", () => {
		const mode: ChatConfigOption = {
			id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
			choices: [{ value: "default", name: "Default", description: "The default mode." }],
		};
		expect(hasProviderPermissionMode([mode])).toBe(false);
		render(<TurnSettingsBar models={[]} settings={{}} configOptions={[mode]} onChangeConfigOption={vi.fn()} />);
		expect(screen.queryByText("Default")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Mode" })).not.toBeInTheDocument();
	});

	it("keeps an agent's own Default mode, with Plan as a toggle beside its permissions", () => {
		render(<TurnSettingsBar harness="kimi" models={[]} settings={{}} onChangeConfigOption={vi.fn()}
			configOptions={[
				{ id: "model", name: "Model", category: "model", type: "select", currentValue: "k3", choices: [{ value: "k3", name: "K3" }, { value: "k3-256k", name: "K3-256k" }] },
				{ id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", choices: [{ value: "low", name: "Thinking Low" }, { value: "high", name: "Thinking High" }] },
				{
					id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "yolo",
					choices: [
						{ value: "default", name: "Default" }, { value: "plan", name: "Plan" },
						{ value: "auto", name: "Auto" }, { value: "yolo", name: "YOLO" },
					],
				},
			]} />);
		// Plan pairs with the agent's Default, so it is the Plan Mode toggle, not a picker named "Mode".
		expect(screen.queryByRole("button", { name: "Model mode for the next turn" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Mode" })).toHaveTextContent("YOLO");
	});

	it("keeps a mapped permission default selectable under its meaningful label", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<TurnSettingsBar models={[]} settings={{ approvalMode: "auto" }} onChangeConfigOption={onChange}
			configOptions={[{
				id: "mode", name: "Permission mode", category: "mode", type: "select", currentValue: "auto",
				choices: [
					{ value: "default", name: "Default", permissionMode: "default" },
					{ value: "auto", name: "Auto", permissionMode: "auto" },
				],
			}]} />);
		await user.click(screen.getByRole("button", { name: "Permission mode" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Use agent permissions" }));
		expect(onChange).toHaveBeenCalledWith("mode", { value: "default" });
	});

	it("keeps an opaque agent setting available after choosing a concrete value", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const option: ChatConfigOption = {
			id: "profile", name: "Profile", type: "select", currentValue: "default",
			choices: [
				{ value: "default", name: "Default" },
				{ value: "fast", name: "Fast" },
			],
		};
		const view = render(<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange} configOptions={[option]} />);
		await user.click(screen.getByRole("button", { name: "Profile" }));
		expect(screen.getByRole("menuitemradio", { name: "Use agent setting", checked: true })).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Default" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: "Fast" }));
		expect(onChange).toHaveBeenCalledWith("profile", { value: "fast" });
		view.rerender(<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange}
			configOptions={[{ ...option, currentValue: "fast" }]} />);
		await user.click(screen.getByRole("button", { name: "Profile" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Use agent setting" }));
		expect(onChange).toHaveBeenLastCalledWith("profile", { value: "default" });
	});

	it("shows a concrete effort level and preserves the native reset value", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const option: ChatConfigOption = {
			id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "default",
			choices: [
				{ value: "default", name: "Default", description: "High" },
				{ value: "low", name: "Low" },
				{ value: "high", name: "High" },
			],
		};
		const view = render(<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange} configOptions={[option]} />);

		const picker = screen.getByRole("button", { name: "Effort" });
		expect(picker).toHaveTextContent("High");
		await user.click(picker);
		expect(screen.queryByRole("menuitemradio", { name: "Default" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(onChange).toHaveBeenCalledWith("effort", { value: "low" });
		view.rerender(<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange}
			configOptions={[{ ...option, currentValue: "low" }]} />);
		await user.click(screen.getByRole("button", { name: "Effort" }));
		expect(screen.queryByRole("menuitemradio", { name: "Use agent effort" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Default" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: "High" }));
		expect(onChange).toHaveBeenLastCalledWith("effort", { value: "default" });
	});

	it("shows the concrete recommended model selected without a duplicate default option", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const option: ChatConfigOption = {
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: "default",
			choices: [
				{ value: "default", name: "Default (recommended)", description: "Opus" },
				{ value: "opus", name: "Opus" },
				{ value: "sonnet", name: "Sonnet" },
			],
		};
		const view = render(<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange} configOptions={[option]} />);

		const picker = screen.getByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("Opus");
		await user.click(picker);
		expect(screen.queryByRole("menuitemradio", { name: /Default/i })).not.toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Opus", checked: true })).toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: "Sonnet" }));
		expect(onChange).toHaveBeenCalledWith("model", { value: "sonnet" });
		view.rerender(<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange}
			configOptions={[{ ...option, currentValue: "sonnet" }]} />);
		await user.click(screen.getByRole("button", { name: "Model" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Opus" }));
		expect(onChange).toHaveBeenLastCalledWith("model", { value: "default" });
	});

	it("searches visible model names without matching hidden choice values", async () => {
		const user = userEvent.setup();
		const choices = [
			{ value: "chatgpt/claude-opus-4-8", name: "Claude Opus 4.8" },
			{ value: "chatgpt/claude-sonnet-4", name: "Claude Sonnet 4" },
			...Array.from({ length: 8 }, (_, index) => ({
				value: `chatgpt/gpt-5.${index + 3}`,
				name: `GPT-5.${index + 3}`,
			})),
		].map((choice) => ({ ...choice, group: "chatgpt", groupName: "ChatGPT" }));
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[{
					id: "model",
					name: "Model",
					category: "model",
					type: "select",
					currentValue: choices[0].value,
					choices,
				}]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model" }));
		await user.type(screen.getByRole("searchbox", { name: "Search models" }), "cl");

		expect(screen.getByRole("menuitemradio", { name: "Claude Opus 4.8" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Claude Sonnet 4" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "GPT-5.3" })).not.toBeInTheDocument();
		expect(screen.getByText("Showing 2 of 2 matching models")).toHaveClass("sr-only");
	});

	it("fires exactly one change per mouse click on a toggle switch", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange}
				configOptions={[OPTIONS[0], { ...OPTIONS[2], currentValue: "build", choices: [
					{ value: "build", name: "Build" },
					{ value: "plan", name: "Plan" },
				] }]} />,
		);
		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it.each(["ao-plan-project-1", "agents/plan-reviewer", "my_plan_agent"])(
		"does not treat custom agent %s as native Plan Mode",
		async (custom) => {
			const user = userEvent.setup();
			const onChange = vi.fn();
			const view = (currentValue: string) => (
				<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange}
					configOptions={[OPTIONS[0], { ...OPTIONS[2], currentValue, choices: [
						{ value: custom, name: custom },
						{ value: "build", name: "Build" },
						{ value: "plan", name: "Plan" },
					] }]} />
			);
			const { rerender } = render(view(custom));
			await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
			expect(screen.getByRole("switch", { name: "Plan Mode" })).not.toBeChecked();
			await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
			expect(onChange).toHaveBeenLastCalledWith("mode", { value: "plan" });
			rerender(view("plan"));
			expect(screen.getByRole("switch", { name: "Plan Mode" })).toBeChecked();
			await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
			expect(onChange).toHaveBeenLastCalledWith("mode", { value: "build" });
		},
	);

	it("toggles Copilot between Agent and Plan and keeps AO's approval control", async () => {
		// The daemon removes Autopilot and allow_all from Copilot's catalog.
		const uri = "https://agentclientprotocol.com/protocol/session-modes#";
		const copilotModes: ChatConfigOption = {
			id: "mode", name: "Mode", category: "mode", type: "select", currentValue: `${uri}agent`,
			choices: [{ value: `${uri}agent`, name: "Agent" }, { value: `${uri}plan`, name: "Plan" }],
		};
		expect(hasProviderPermissionMode([copilotModes])).toBe(false);
		const user = userEvent.setup();
		const onChange = vi.fn();
		const view = (currentValue: string) => (
			<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange}
				configOptions={[{ ...copilotModes, currentValue }]} />
		);
		const { rerender } = render(view(`${uri}agent`));
		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).not.toBeChecked();
		await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
		expect(onChange).toHaveBeenLastCalledWith("mode", { value: `${uri}plan` });
		rerender(view(`${uri}plan`));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).toBeChecked();
		await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
		expect(onChange).toHaveBeenLastCalledWith("mode", { value: `${uri}agent` });
		rerender(view(`${uri}agent`));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).not.toBeChecked();
	});

	it("toggles a menu row from the keyboard with Enter and keeps the menu open", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<TurnSettingsBar models={[]} settings={{}} onChangeConfigOption={onChange} configOptions={OPTIONS} />);
		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		const row = screen.getByRole("switch", { name: "Fast mode" }).closest("[role='menuitem']") as HTMLElement;
		row.focus();
		await user.keyboard("{Enter}");
		expect(onChange).toHaveBeenCalledWith("fast", { enabled: true });
		expect(screen.getByRole("switch", { name: "Fast mode" })).toBeInTheDocument();
	});

	it("keeps OpenCode Plan Mode reversible through its Build mode", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const mode: ChatConfigOption = {
			id: "mode",
			name: "Session Mode",
			category: "mode",
			type: "select",
			currentValue: "build",
			choices: [
				{ value: "build", name: "build" },
				{ value: "agents/custom", name: "agents/custom" },
				{ value: "plan", name: "plan" },
			],
		};
		const view = (currentValue: string) => (
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[0], { ...mode, currentValue }]}
				onChangeConfigOption={onChange}
			/>
		);
		const { rerender } = render(view("build"));
		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).not.toBeChecked();
		await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
		expect(onChange).toHaveBeenLastCalledWith("mode", { value: "plan" });
		rerender(view("plan"));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).toBeChecked();
		await user.keyboard("{Escape}");
		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
		expect(onChange).toHaveBeenLastCalledWith("mode", { value: "build" });
		rerender(view("build"));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).not.toBeChecked();
	});

	it("keeps model, effort, and provider mode explicit while hiding ACP agent internals", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={OPTIONS}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		const tools = screen.getByRole("group", { name: "Turn settings" });
		expect(
			within(tools).getByRole("button", { name: "Model and reasoning effort for the next turn" }),
		).toHaveTextContent("Opus 5 High");
		expect(within(tools).getByRole("button", { name: "Permission mode" })).toHaveTextContent(
			"Bypass Permissions",
		);
		expect(
			within(tools).getByRole("button", { name: "Model and reasoning effort for the next turn" })
				.querySelector(".icon-chevron-down"),
		).toBeNull();
		// The permission button reads as a select: value first, caret second.
		expect(within(tools).getByRole("button", { name: "Permission mode" }).querySelector(".icon-chevron-down")).not.toBeNull();
		expect(within(tools).queryByRole("button", { name: "Fast mode" })).not.toBeInTheDocument();
		expect(within(tools).queryByRole("button", { name: "Agent" })).not.toBeInTheDocument();
		expect(screen.queryByText("Default")).not.toBeInTheDocument();
		expect(screen.queryByText("Provider default")).not.toBeInTheDocument();

		await user.click(
			screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }),
		);
		expect(screen.getByText("Model")).toBeInTheDocument();
		expect(screen.getByText("Effort")).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Plan Mode" })).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Fast mode" })).toBeInTheDocument();
		await user.click(screen.getByRole("menuitem", { name: /Model/ }));
		expect(screen.getByRole("menuitemradio", { name: "Opus 5", checked: true })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Sonnet 5", checked: false })).toBeInTheDocument();
		expect(screen.queryByText("Agent")).not.toBeInTheDocument();
		expect(screen.queryByText("More")).not.toBeInTheDocument();
	});

	it("maps Agent Mode back to the provider's Manual value", async () => {
		const onChange = vi.fn();
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[0], { ...OPTIONS[2], currentValue: "plan" }]}
				onChangeConfigOption={onChange}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
		expect(onChange).toHaveBeenCalledWith("mode", { value: "manual" });
	});

	it("keeps a select-based Fast Mode beside Plan Mode instead of nesting it under More", async () => {
		const onChange = vi.fn();
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[
					OPTIONS[0],
					OPTIONS[2],
					{
						id: "fast-mode",
						name: "Fast mode",
						type: "select",
						currentValue: "off",
						choices: [
							{ value: "on", name: "On" },
							{ value: "off", name: "Off" },
						],
					},
				]}
				onChangeConfigOption={onChange}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Fast mode" })).toBeInTheDocument();
		expect(screen.queryByText("More")).not.toBeInTheDocument();
		await user.click(screen.getByRole("switch", { name: "Fast mode" }));
		expect(onChange).toHaveBeenCalledWith("fast-mode", { value: "on" });
	});

	it("keeps renamed boolean provider options beside the execution mode", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[
					OPTIONS[0],
					OPTIONS[2],
					{ id: "turbo", name: "Turbo", type: "boolean", currentBoolean: false, choices: [] },
				]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		expect(screen.getByRole("switch", { name: "Turbo" })).toBeInTheDocument();
		expect(screen.queryByText("More")).not.toBeInTheDocument();
	});

	it("keeps unclassified provider options accessible", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[
					OPTIONS[0],
					{
						id: "verbosity",
						name: "Verbosity",
						type: "select",
						currentValue: "high",
						choices: [
							{ value: "low", name: "Low" },
							{ value: "high", name: "High" },
						],
					},
				]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		expect(screen.getByText("More")).toBeInTheDocument();
	});

	it("disables provider controls while a catalog-replacing change is in flight", () => {
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[0]]}
				configPending
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model" })).toBeDisabled();
	});

	it("hides permissions while the provider is in plan mode", () => {
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[0], { ...OPTIONS[2], currentValue: "plan" }]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" })).toHaveTextContent("Opus 5");
		expect(screen.queryByRole("button", { name: "Permission mode" })).not.toBeInTheDocument();
	});

	it("shows no permission control when the chat's permissions are fixed", () => {
		const { rerender } = render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[0], OPTIONS[2]]}
				onChangeConfigOption={vi.fn()}
				permissionsFixed
			/>,
		);
		expect(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" })).toHaveTextContent("Opus 5");
		expect(screen.queryByRole("button", { name: "Permission mode" })).not.toBeInTheDocument();

		rerender(
			<TurnSettingsBar
				harness="codex"
				models={[]}
				settings={{}}
				onChange={vi.fn()}
				onRememberPermissions={vi.fn()}
				permissionsFixed
			/>,
		);
		expect(screen.queryByRole("button", { name: "Approval policy for the next turn" })).not.toBeInTheDocument();

		// Plan stays; the permission control does not come back beside it.
		rerender(
			<TurnSettingsBar
				harness="codex"
				models={[]}
				settings={{ planMode: true }}
				onChange={vi.fn()}
				onRememberPermissions={vi.fn()}
				agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
				permissionsFixed
			/>,
		);
		expect(screen.queryByRole("button", { name: "Approval policy for the next turn" })).not.toBeInTheDocument();
		expect(screen.queryByText("Remember for this project")).not.toBeInTheDocument();
	});

	it("keeps plan and agent modes out of the permissions menu", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[2]]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Permission mode" }));
		expect(screen.getByRole("menuitemradio", { name: "Manual" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Bypass Permissions" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Plan Mode" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Agent Mode" })).not.toBeInTheDocument();
	});

	it("sends the provider's opaque value id when a selection changes", async () => {
		const onChange = vi.fn();
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[0]]}
				onChangeConfigOption={onChange}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Sonnet 5" }));
		expect(onChange).toHaveBeenCalledWith("model", { value: "sonnet" });
	});

	it("shows Codex's three native permission choices", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<TurnSettingsBar
				harness="codex"
				models={[]}
				settings={{}}
				onChange={onChange}
			/>,
		);

		expect(screen.getByRole("button", { name: "Approval policy for the next turn" })).toHaveTextContent(
			"Full access",
		);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		expect(screen.getByRole("menuitemradio", { name: "Ask for approval" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Approve for me" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Bypass permissions" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Default approvals" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Accept edits" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Auto-approve" })).not.toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Full access" })).toBeInTheDocument();

		await user.click(screen.getByRole("menuitemradio", { name: "Approve for me" }));
		expect(onChange).toHaveBeenCalledWith({ approvalMode: "auto" }, "approvalMode");
	});

	// Hermes' default session mode governs only its file-edit tool; ordinary
	// shell commands still run without asking, so the hint copy must not read
	// stronger than Hermes behaves.
	it("describes what Hermes' Default actually gates in the approval menu", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="hermes"
				models={[]}
				settings={{ approvalMode: "default" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
			/>,
		);

		// A narrow composer hides the label; the tooltip and description keep the mode.
		const trigger = screen.getByRole("button", { name: "Approval policy for the next turn" });
		const mode = trigger.getAttribute("aria-description");
		expect(mode).toBeTruthy();
		expect(trigger).toHaveAttribute("title", `Approval policy for the next turn: ${mode}`);
		await user.click(trigger);
		expect(screen.getByText("Asks before file edits; shell commands run without asking")).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: /Use agent permissions/ })).toHaveAttribute("aria-checked", "true");
	});

	// A Cloud chat keeps its approval mode unless the change is marked as a pick
	// from this menu, so the unified bar's rows must mark it like the plain rows do.
	it("reports a pick from the unified bar's approval menu as an approval pick", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{ model: "sonnet", approvalMode: "bypass-permissions" }}
				onChange={onChange}
				agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: /Accept edits/ }));
		expect(onChange).toHaveBeenLastCalledWith({ model: "sonnet", approvalMode: "accept-edits" }, "approvalMode");
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.keyboard("{Home}{Enter}");
		expect(onChange).toHaveBeenLastCalledWith({ model: "sonnet", approvalMode: "default" }, "approvalMode");
	});

	it("passes a model's note, such as the orchestrator's model, to the agent picker", () => {
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[
					{ id: "sonnet", displayName: "Sonnet", default: true },
					{ id: "opus", displayName: "Opus", default: false, hint: "Same as orchestrator" },
				]}
				settings={{ model: "opus" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
			/>,
		);
		expect(agentPicker.current?.models.find((model) => model.id === "opus")?.hint).toBe("Same as orchestrator");
		expect(agentPicker.current?.models.find((model) => model.id === "sonnet")?.hint).toBeUndefined();
	});

	it("passes a provider choice's note to the agent picker", () => {
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{}}
				configOptions={[{ id: "model", name: "Model", category: "model", type: "select", currentValue: "opus", choices: [
					{ value: "sonnet", name: "Sonnet" },
					{ value: "opus", name: "Opus", hint: "Same as orchestrator" },
				] }]}
				onChangeConfigOption={vi.fn()}
				agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
			/>,
		);
		expect(agentPicker.current?.models.find((model) => model.id === "opus")?.hint).toBe("Same as orchestrator");
	});

	it("keeps Cloud model and effort choices without a per-turn permission picker", () => {		render(
			<TurnSettingsBar
				harness="codex"
				models={[{ id: "codex-test", displayName: "Codex Test", default: true, efforts: ["low", "high"] }]}
				settings={{}}
				onChange={vi.fn()}
				showApprovalMode={false}
			/>,
		);
		expect(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" })).toHaveTextContent("Codex Test");
		expect(screen.queryByRole("button", { name: "Approval policy for the next turn" })).not.toBeInTheDocument();
	});

	it("shows the Cloud mode picker for a provider with no model catalog", async () => {
		const onChange = vi.fn();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				showApprovalMode={false}
				configOptions={[{
					id: "mode", category: "mode", name: "Permission mode", type: "select",
					currentValue: "trusted",
					choices: [{ value: "standard", name: "Standard" }, { value: "trusted", name: "Full access" }],
				}]}
				onChangeConfigOption={onChange}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Permission mode" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Standard" }));
		expect(onChange).toHaveBeenCalledWith("mode", { value: "standard" });
	});

	it("keeps Codex native model+effort in one trigger when the provider has no catalog", () => {
		render(
			<TurnSettingsBar
				harness="codex"
				models={[
					{ id: "gpt-5.6-terra", displayName: "gpt-5.6-terra", default: true, efforts: ["high"] },
				]}
				settings={{ model: "gpt-5.6-terra", reasoningEffort: "high" }}
				onChange={vi.fn()}
			/>,
		);

		expect(
			screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }),
		).toHaveTextContent("gpt-5.6-terra High");
		expect(screen.getByRole("button", { name: "Approval policy for the next turn" })).toHaveTextContent(
			"Full access",
		);
	});

	it("labels bypass permission policy plainly", () => {
		render(
			<TurnSettingsBar
				models={[]}
				settings={{ approvalMode: "bypass-permissions" }}
				onChange={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Approval policy for the next turn" })).toHaveTextContent(
			"Bypass permissions",
		);
	});
	it("distinguishes Codex bypass permissions from its default full-access posture", () => {
		render(
			<TurnSettingsBar
				harness="codex"
				models={[]}
				settings={{ approvalMode: "bypass-permissions" }}
				onChange={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Approval policy for the next turn" })).toHaveTextContent(
			"Bypass permissions",
		);
	});
	it("keeps a lone extra option as its own picker rather than inventing a model menu", () => {
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[3]]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Fast mode" })).toHaveTextContent("Off");
		expect(
			screen.queryByRole("button", { name: "Model and reasoning effort for the next turn" }),
		).not.toBeInTheDocument();
	});
});

describe("remember project permissions", () => {
	it("limits Codex approval choices to the Cloud session's permission ceiling", async () => {
		const user = userEvent.setup();
		render(<TurnSettingsBar models={[]} harness="codex" settings={{ approvalMode: "accept-edits" }}
			approvalModes={["accept-edits", "auto"]} onChange={vi.fn()} />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		expect(screen.getByRole("menuitemradio", { name: "Ask for approval" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Approve for me" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Full access" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Bypass permissions" })).not.toBeInTheDocument();
	});
	it("shows a mode the selected model cannot run as unavailable, and says which mode runs instead", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<TurnSettingsBar models={[]} harness="claude-code" settings={{ approvalMode: "accept-edits" }}
			approvalModes={["default", "accept-edits", "bypass-permissions"]}
			approvalModeLimits={{ model: "Haiku", unavailable: ["auto"], requested: "auto" }} onChange={onChange} />);
		const trigger = screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(trigger).toHaveTextContent("Accept edits");
		await user.click(trigger);
		expect(screen.getByRole("note")).toHaveTextContent("Auto-approve isn't available for Haiku; using Accept edits.");
		const auto = screen.getByRole("menuitemradio", { name: /Auto-approve/ });
		expect(auto).toHaveTextContent("Not available for Haiku");
		expect(auto).toHaveAttribute("aria-disabled", "true");
		await user.click(auto);
		expect(onChange).not.toHaveBeenCalled();
		expect(screen.getByRole("menuitemradio", { name: "Accept edits" })).toHaveAttribute("aria-checked", "true");
	});
	it("keeps choosing a session policy separate from remembering the confirmed policy", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const remember = vi.fn();
		const { rerender } = render(<TurnSettingsBar models={[]} harness="codex"
			settings={{ approvalMode: "auto" }} onChange={onChange} onRememberPermissions={remember} />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Full access" }));
		expect(onChange).toHaveBeenCalledWith({ approvalMode: "default" }, "approvalMode");
		expect(remember).not.toHaveBeenCalled();
		rerender(<TurnSettingsBar models={[]} harness="codex"
			settings={{ approvalMode: "default" }} onChange={onChange} onRememberPermissions={remember} />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith("default");
	});

	it("shows remembering as a switch that forgets when turned off", async () => {
		const user = userEvent.setup();
		const remember = vi.fn();
		const props = { models: [], settings: { approvalMode: "auto" as const }, onChange: vi.fn(), onRememberPermissions: remember };
		const { rerender } = render(<TurnSettingsBar {...props} rememberedPermissionMode="default" />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		expect(screen.getByRole("switch", { name: "Remember for this project" })).not.toBeChecked();
		rerender(<TurnSettingsBar {...props} rememberedPermissionMode="auto" />);
		expect(screen.getByRole("switch", { name: "Remember for this project" })).toBeChecked();
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith(null);
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
	});

	it("reads Codex Full access as remembered when the project stores it as bypass", async () => {
		const user = userEvent.setup();
		render(<TurnSettingsBar models={[]} harness="codex" settings={{ approvalMode: "default" }}
			onChange={vi.fn()} onRememberPermissions={vi.fn()} rememberedPermissionMode="bypass-permissions" />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		expect(screen.getByRole("switch", { name: "Remember for this project" })).toBeChecked();
	});

	it("remembers a provider choice only through its daemon-supplied permission mapping", async () => {
		const user = userEvent.setup();
		const remember = vi.fn();
		render(<TurnSettingsBar models={[]} settings={{ approvalMode: "auto" }}
			configOptions={[{ ...OPTIONS[2], choices: [
				{ value: "bypass", name: "Bypass Permissions", permissionMode: "bypass-permissions" },
			] }]} onChangeConfigOption={vi.fn()} onRememberPermissions={remember} />);
		await user.click(screen.getByRole("button", { name: "Permission mode" }));
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith("bypass-permissions");
	});

	it("does not substitute a stale AO mode for an unmapped provider choice", async () => {
		const user = userEvent.setup();
		render(<TurnSettingsBar models={[]} settings={{ approvalMode: "auto" }}
			configOptions={[OPTIONS[2]]} onChangeConfigOption={vi.fn()} onRememberPermissions={vi.fn()} />);
		await user.click(screen.getByRole("button", { name: "Permission mode" }));
		expect(screen.queryByRole("switch", { name: "Remember for this project" })).not.toBeInTheDocument();
	});

	it("disables overlapping writes and shows save errors", () => {
		const props = { models: [], settings: {}, onChange: vi.fn(), onRememberPermissions: vi.fn() };
		const { rerender } = render(<TurnSettingsBar {...props} rememberPermissionsPending />);
		expect(screen.getByRole("button", { name: "Approval policy for the next turn" })).toBeDisabled();
		rerender(<TurnSettingsBar {...props} rememberPermissionsError="Could not save project default" />);
		expect(screen.getByRole("alert")).toHaveTextContent("Could not save project default");
		expect(screen.getByRole("button", { name: "Approval policy for the next turn" })).toBeEnabled();
	});

	it("shows a settings error inside the picker row, so the composer does not grow", async () => {
		const message = "the agent rejected that model because the account cannot use it";
		const props = { models: [], settings: {}, onChange: vi.fn() };
		const { rerender } = render(<TurnSettingsBar {...props} />);
		const bar = screen.getByRole("group", { name: "Turn settings" });
		const row = bar.firstElementChild as HTMLElement;
		expect(bar.children).toHaveLength(1);
		expect(row).toHaveClass("h-7");
		expect(row).toContainElement(screen.getByRole("button", { name: "Approval policy for the next turn" }));

		rerender(<TurnSettingsBar {...props} error={message} rememberPermissionsError="Could not save project default" />);
		const alert = screen.getByRole("alert");
		expect(row).toContainElement(alert);
		// The row stays the only child of the bar: nothing is stacked under it.
		expect(bar.children).toHaveLength(1);
		expect(alert).toHaveTextContent(message);
		expect(alert).toHaveTextContent("Could not save project default");
		// However narrow the row, the warning icon keeps its room.
		expect(alert).toHaveClass("min-w-3.5");
		// The line truncates to the free space; keyboard focus opens the whole message.
		expect(alert).toHaveAttribute("tabindex", "0");
		act(() => alert.focus());
		expect(await screen.findByRole("tooltip")).toHaveTextContent(`${message} · Could not save project default`);
	});

	it("says why the agent refused Auto and which mode runs instead", async () => {
		const user = userEvent.setup();
		const onChangeConfigOption = vi.fn();
		const option: ChatConfigOption = { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", choices: [
			{ value: "auto", name: "Auto", permissionMode: "auto", unavailableReason: "Turned off in Claude's settings" },
			{ value: "default", name: "Manual", permissionMode: "default" },
		] };
		const { rerender } = render(<TurnSettingsBar models={[]} harness="claude-code" settings={{ approvalMode: "auto" }} configOptions={[option]} onChangeConfigOption={onChangeConfigOption} />);
		const trigger = screen.getByRole("button", { name: "Mode" });
		expect(trigger).toHaveTextContent("Manual");
		await user.click(trigger);
		expect(screen.getByRole("note")).toHaveTextContent("Auto isn't available; using Manual.");
		const auto = screen.getByRole("menuitemradio", { name: /Auto/ });
		expect(auto).toHaveTextContent("Turned off in Claude's settings");
		expect(auto).toHaveAttribute("aria-disabled", "true");
		rerender(<TurnSettingsBar models={[]} harness="claude-code" settings={{ approvalMode: "default" }} configOptions={[option]} onChangeConfigOption={onChangeConfigOption} />);
		expect(screen.queryByRole("note")).not.toBeInTheDocument();
	});

	it("remembers a Claude mode for this project or for all projects from one choice", async () => {
		const user = userEvent.setup();
		const remember = vi.fn(async () => undefined);
		const rememberForAll = vi.fn(async () => undefined);
		const option: ChatConfigOption = { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "bypassPermissions", choices: [
			{ value: "auto", name: "Auto", permissionMode: "auto" },
			{ value: "bypassPermissions", name: "Bypass Permissions", permissionMode: "bypass-permissions" },
		] };
		const props = { models: [], harness: "claude-code", settings: { approvalMode: "bypass-permissions" as const }, configOptions: [option], onChangeConfigOption: vi.fn(), onRememberPermissions: remember, onRememberForAllProjects: rememberForAll };
		const { rerender } = render(<TurnSettingsBar {...props} />);
		await user.click(screen.getByRole("button", { name: "Mode" }));
		expect(screen.queryByRole("switch", { name: "Remember for this project" })).not.toBeInTheDocument();
		const segment = (name: string) => screen.getByRole("menuitemradio", { name });
		expect(segment("Off")).toHaveAttribute("aria-checked", "true");

		await user.click(segment("This project"));
		expect(remember).toHaveBeenLastCalledWith("bypass-permissions");
		rerender(<TurnSettingsBar {...props} rememberedPermissionMode="bypass-permissions" />);
		expect(segment("This project")).toHaveAttribute("aria-checked", "true");

		await user.click(segment("All projects"));
		expect(rememberForAll).toHaveBeenLastCalledWith("bypass-permissions");
		expect(remember).toHaveBeenLastCalledWith(null);
		rerender(<TurnSettingsBar {...props} appPermissionMode="bypass-permissions" />);
		expect(segment("All projects")).toHaveAttribute("aria-checked", "true");

		await user.click(segment("Off"));
		expect(rememberForAll).toHaveBeenLastCalledWith(null);
		expect(remember).toHaveBeenCalledTimes(2);
	});

	it("clears a project's other saved mode for All projects, and both saves for Off", async () => {
		const user = userEvent.setup();
		const remember = vi.fn(async () => undefined);
		const rememberForAll = vi.fn(async () => undefined);
		const option: ChatConfigOption = { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "bypassPermissions", choices: [
			{ value: "auto", name: "Auto", permissionMode: "auto" },
			{ value: "bypassPermissions", name: "Bypass Permissions", permissionMode: "bypass-permissions" },
		] };
		const props = { models: [], harness: "claude-code", settings: { approvalMode: "bypass-permissions" as const }, configOptions: [option], onChangeConfigOption: vi.fn(), onRememberPermissions: remember, onRememberForAllProjects: rememberForAll };
		const { rerender } = render(<TurnSettingsBar {...props} rememberedPermissionMode="auto" appPermissionMode="bypass-permissions" />);
		await user.click(screen.getByRole("button", { name: "Mode" }));
		const segment = (name: string) => screen.getByRole("menuitemradio", { name });
		expect(segment("Off")).toHaveAttribute("aria-checked", "true");
		await user.click(segment("All projects"));
		expect(rememberForAll).toHaveBeenLastCalledWith("bypass-permissions");
		expect(remember).toHaveBeenLastCalledWith(null);

		remember.mockClear();
		rememberForAll.mockClear();
		rerender(<TurnSettingsBar {...props} rememberedPermissionMode="bypass-permissions" appPermissionMode="bypass-permissions" />);
		expect(segment("This project")).toHaveAttribute("aria-checked", "true");
		await user.click(segment("Off"));
		expect(remember).toHaveBeenCalledWith(null);
		expect(rememberForAll).toHaveBeenCalledWith(null);
	});

	it("matches the remembered mode against the provider mode instead of stale native settings", async () => {
		const user = userEvent.setup();
		const props = { models: [], settings: { approvalMode: "auto" as const }, onChangeConfigOption: vi.fn(), onRememberPermissions: vi.fn() };
		const option: ChatConfigOption = { ...OPTIONS[2], currentValue: "manual", choices: [
			{ value: "auto", name: "Auto", permissionMode: "auto" },
			{ value: "manual", name: "Manual", permissionMode: "default" },
		] };
		const { rerender } = render(<TurnSettingsBar {...props} configOptions={[option]} rememberedPermissionMode="auto" />);
		await user.click(screen.getByRole("button", { name: "Permission mode" }));
		expect(screen.getByRole("switch", { name: "Remember for this project" })).not.toBeChecked();
		rerender(<TurnSettingsBar {...props} configOptions={[{ ...option, currentValue: "auto" }]} rememberedPermissionMode="auto" />);
		expect(screen.getByRole("switch", { name: "Remember for this project" })).toBeChecked();
	});

	// Regression: for an ACP session where the AO tier is auto/bypass-permissions but the
	// provider's current ACP choice maps to accept-edits (many-to-one echo), "Remember for
	// this project" must save the effective AO tier, not the catalog label.
	it.each([
		{ approvalMode: "auto" as const, label: "auto" },
		{ approvalMode: "bypass-permissions" as const, label: "bypass-permissions" },
	])("remembers the effective AO tier ($label) rather than the echoed accept-edits choice", async ({ approvalMode }) => {
		const user = userEvent.setup();
		const remember = vi.fn();
		const modeOption: ChatConfigOption = {
			id: "mode", name: "Permission mode", category: "mode", type: "select",
			currentValue: "accept",
			choices: [
				{ value: "ask", name: "Ask", permissionMode: "default" },
				{ value: "accept", name: "Accept edits", permissionMode: "accept-edits" },
				{ value: "auto-approve", name: "Auto-approve", permissionMode: "auto" },
			],
		};
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode }}
			configOptions={[modeOption]} onChangeConfigOption={vi.fn()} onRememberPermissions={remember} />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith(approvalMode);
	});

	it("shows Remember checked when the saved mode matches the effective AO tier for an echoed accept-edits choice", async () => {
		const user = userEvent.setup();
		const modeOption: ChatConfigOption = {
			id: "mode", name: "Permission mode", category: "mode", type: "select",
			currentValue: "accept",
			choices: [
				{ value: "ask", name: "Ask", permissionMode: "default" },
				{ value: "accept", name: "Accept edits", permissionMode: "accept-edits" },
				{ value: "auto-approve", name: "Auto-approve", permissionMode: "auto" },
			],
		};
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode: "auto" }}
			configOptions={[modeOption]} onChangeConfigOption={vi.fn()} onRememberPermissions={vi.fn()}
			rememberedPermissionMode="auto" />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		expect(screen.getByRole("switch", { name: "Remember for this project" })).toBeChecked();
	});

	it("saves accept-edits when the user explicitly selects it in an ACP session", async () => {
		const user = userEvent.setup();
		const remember = vi.fn();
		// settings.approvalMode is accept-edits: an explicit selection, not a passive echo.
		const modeOption: ChatConfigOption = {
			id: "mode", name: "Permission mode", category: "mode", type: "select",
			currentValue: "accept",
			choices: [
				{ value: "ask", name: "Ask", permissionMode: "default" },
				{ value: "accept", name: "Accept edits", permissionMode: "accept-edits" },
				{ value: "auto-approve", name: "Auto-approve", permissionMode: "auto" },
			],
		};
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode: "accept-edits" }}
			configOptions={[modeOption]} onChangeConfigOption={vi.fn()} onRememberPermissions={remember} />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith("accept-edits");
	});

	it("saves the provider's accept-edits choice for non-agy harnesses", async () => {
		const user = userEvent.setup();
		const remember = vi.fn();
		const modeOption: ChatConfigOption = {
			id: "mode", name: "Permission mode", category: "mode", type: "select",
			currentValue: "accept",
			choices: [
				{ value: "ask", name: "Ask", permissionMode: "default" },
				{ value: "accept", name: "Accept edits", permissionMode: "accept-edits" },
				{ value: "auto-approve", name: "Auto-approve", permissionMode: "auto" },
			],
		};
		render(<TurnSettingsBar harness="claude-code" models={[]} settings={{ approvalMode: "auto" }}
			configOptions={[modeOption]} onChangeConfigOption={vi.fn()} onRememberPermissions={remember} />);
		await user.click(screen.getByRole("button", { name: "Permission mode" }));
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith("accept-edits");
	});

});

describe("native model selection", () => {
	it("keeps Claude model choices while allowing effort reset", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<TurnSettingsBar harness="claude-code" onChange={onChange}
			settings={{ model: "default", reasoningEffort: "default" }} models={[
				{ id: "default", displayName: "Claude Opus", default: true, efforts: ["default", "low", "high"], defaultEffort: "default" },
				{ id: "opus", displayName: "Claude Opus", default: false },
				{ id: "sonnet", displayName: "Claude Sonnet", default: false },
			]} />);
		const picker = screen.getByRole("button", { name: "Model and reasoning effort for the next turn" });
		expect(picker).toHaveTextContent(/^Opus$/);
		await user.click(picker);
		await user.keyboard("{ArrowDown}{ArrowRight}");
		expect(screen.getAllByRole("menuitemradio", { name: "Opus" })).toHaveLength(1);
		expect(screen.queryByRole("menuitemradio", { name: "Default" })).not.toBeInTheDocument();
		await user.keyboard("{ArrowLeft}{ArrowDown}{ArrowRight}");
		expect(screen.queryByRole("menuitemradio", { name: "Default" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: "High" }));
		expect(onChange).toHaveBeenCalledWith({ model: "default", reasoningEffort: "high" });
	});

	it("lets a saved effort be cleared when the model offers no effort levels", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<TurnSettingsBar harness="claude-code" onChange={onChange}
			settings={{ model: "plain", reasoningEffort: "high" }}
			models={[{ id: "plain", displayName: "Plain", default: true, efforts: [] }]} />);
		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		await user.keyboard("{ArrowDown}{ArrowDown}{ArrowRight}");
		expect(screen.getByRole("menuitem", { name: "High (unavailable)" })).toHaveAttribute("aria-disabled", "true");
		await user.click(screen.getByRole("menuitem", { name: "Clear effort" }));
		expect(onChange).toHaveBeenCalledWith({ model: "plain", reasoningEffort: undefined });
	});

	it("keeps an explicit model visible when the catalog does not contain it", () => {
		render(
			<TurnSettingsBar
				models={[
					{ id: "astra", displayName: "Astra", default: true, efforts: ["high"], defaultEffort: "high" },
				]}
				settings={{ model: "nano" }}
				onChange={vi.fn()}
				harness="codex"
			/>,
		);
		expect(
			screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }),
		).toHaveTextContent(/^nano$/);
	});
});

describe("Cursor Ask and Agent chat modes", () => {
	// Values are deliberately not lowercase: AO must round-trip whatever the
	// provider advertised, never a value re-derived from the label.
	const CURSOR_MODE: ChatConfigOption = {
		id: "mode",
		name: "Chat mode",
		category: "mode",
		type: "select",
		currentValue: "ASK",
		choices: [
			{ value: "ASK", name: "Ask" },
			{ value: "AGENT", name: "Agent" },
		],
	};

	it("treats Ask and Agent as execution modes when one option advertises the pair", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODE]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		const trigger = screen.getByRole("button", { name: "Model mode for the next turn" });
		await user.click(trigger);
		expect(screen.getByRole("menuitemradio", { name: "Ask" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Agent" })).toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Plan Mode" })).not.toBeInTheDocument();
	});

	it("shows the provider's current choice, starting on Ask", () => {
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODE]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model mode for the next turn" })).toHaveTextContent(
			"Ask",
		);
	});

	it("shows Agent on the trigger once the provider reports Agent", () => {
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[{ ...CURSOR_MODE, currentValue: "AGENT" }]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model mode for the next turn" })).toHaveTextContent(
			"Agent",
		);
	});

	it("sends each mode's exact advertised value rather than a normalized label", async () => {
		const onChange = vi.fn();
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODE]}
				onChangeConfigOption={onChange}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Agent" }));
		expect(onChange).toHaveBeenCalledWith("mode", { value: "AGENT" });

		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Ask" }));
		expect(onChange).toHaveBeenLastCalledWith("mode", { value: "ASK" });
	});

	it("exposes exactly one execution control for the Ask/Agent pair", () => {
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODE]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getAllByRole("button", { name: "Model mode for the next turn" })).toHaveLength(1);
		expect(screen.queryByRole("button", { name: "Chat mode" })).not.toBeInTheDocument();
		expect(
			screen.queryByRole("button", { name: "Approval policy for the next turn" }),
		).not.toBeInTheDocument();
	});

	it("keeps Ask out of the approval menu, which stays AO's own policy list", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODE]}
				onChange={vi.fn()}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		const approvals = screen.getByRole("button", { name: "Approval policy for the next turn" });
		await user.click(approvals);
		expect(screen.queryByRole("menuitemradio", { name: "Ask" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Agent" })).not.toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Use agent permissions" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Accept edits" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Auto-approve" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Bypass permissions" })).toBeInTheDocument();
	});

	it("does not read a lone approval-flavoured Ask as an execution mode", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[
					{
						id: "mode",
						name: "Permission mode",
						category: "mode",
						type: "select",
						currentValue: "ask",
						choices: [
							{ value: "ask", name: "Ask for approval" },
							{ value: "auto", name: "Approve for me" },
						],
					},
				]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(
			screen.queryByRole("button", { name: "Model mode for the next turn" }),
		).not.toBeInTheDocument();
		const trigger = screen.getByRole("button", { name: "Permission mode" });
		expect(trigger).toHaveTextContent("Ask for approval");
		await user.click(trigger);
		expect(screen.getByRole("menuitemradio", { name: "Ask for approval" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Approve for me" })).toBeInTheDocument();
	});

	it("keeps the Plan/Agent mode control and its Manual wire value unchanged", async () => {
		const onChange = vi.fn();
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[OPTIONS[2]]}
				onChangeConfigOption={onChange}
			/>,
		);

		expect(screen.getByRole("button", { name: "Permission mode" })).toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		const planSwitch = screen.getByRole("switch", { name: "Plan Mode" });
		expect(planSwitch).not.toBeChecked();
		await user.click(planSwitch);
		expect(onChange).toHaveBeenCalledWith("mode", { value: "plan" });
	});

	it("does not confuse a provider-owned agent option with AO's session controls", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODE, OPTIONS[4]]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.queryByRole("button", { name: "Agent" })).not.toBeInTheDocument();
		expect(screen.queryByText("Code reviewer")).not.toBeInTheDocument();
		const trigger = screen.getByRole("button", { name: "Model mode for the next turn" });
		expect(trigger).toHaveTextContent("Ask");
		await user.click(trigger);
		expect(screen.queryByRole("menuitemradio", { name: "Code reviewer" })).not.toBeInTheDocument();
	});
});

// Captured from a live `cursor-agent acp` session/new response: Cursor advertises
// three postures in one mode option, alongside its own model catalog.
describe("Cursor's live Agent/Plan/Ask mode catalog", () => {
	const CURSOR_MODES: ChatConfigOption = {
		id: "mode",
		name: "Mode",
		category: "mode",
		type: "select",
		currentValue: "agent",
		choices: [
			{ value: "agent", name: "Agent", description: "Full agent capabilities with tool access" },
			{ value: "plan", name: "Plan", description: "Read-only mode for planning" },
			{ value: "ask", name: "Ask", description: "Q&A mode - no edits or command execution" },
		],
	};
	const CURSOR_MODELS: ChatConfigOption = {
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue: "grok-4.6[effort=high,fast=true]",
		choices: [
			{ value: "default[]", name: "Auto" },
			{ value: "grok-4.6[effort=high,fast=true]", name: "grok-4.6" },
		],
	};

	it("keeps the mode control visible beside the model picker rather than nested in it", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODELS, CURSOR_MODES]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		const modeTrigger = screen.getByRole("button", { name: "Model mode for the next turn" });
		expect(modeTrigger).toHaveTextContent("Agent");
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("grok-4.6");

		await user.click(modeTrigger);
		expect(screen.getByRole("menuitemradio", { name: "Agent" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Plan" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Ask" })).toBeInTheDocument();
	});

	it("sends Cursor's own mode ids, including the bracketed model ids untouched", async () => {
		const onChange = vi.fn();
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODELS, CURSOR_MODES]}
				onChangeConfigOption={onChange}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Ask" }));
		expect(onChange).toHaveBeenCalledWith("mode", { value: "ask" });

		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Agent" }));
		expect(onChange).toHaveBeenLastCalledWith("mode", { value: "agent" });

		await user.click(screen.getByRole("button", { name: "Model" }));
		await user.click(screen.getByRole("menuitemradio", { name: "grok-4.6" }));
		expect(onChange).toHaveBeenLastCalledWith("model", {
			value: "grok-4.6[effort=high,fast=true]",
		});
	});

	it("shows Ask on the trigger when Cursor reports Ask as current", () => {
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODELS, { ...CURSOR_MODES, currentValue: "ask" }]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model mode for the next turn" })).toHaveTextContent(
			"Ask",
		);
	});

	it("names the option rather than asserting a posture the provider did not report", () => {
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[{ ...CURSOR_MODES, currentValue: undefined }]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		const trigger = screen.getByRole("button", { name: "Model mode for the next turn" });
		expect(trigger).toHaveTextContent("Mode");
		expect(trigger).not.toHaveTextContent("Agent Mode");
	});

	it("does not claim a posture when the current value is a permission shown elsewhere", () => {
		render(
			<TurnSettingsBar
				models={[]}
				settings={{}}
				configOptions={[
					{
						id: "mode",
						name: "Chat mode",
						category: "mode",
						type: "select",
						currentValue: "bypass",
						choices: [
							{ value: "agent", name: "Agent" },
							{ value: "ask", name: "Ask" },
							{ value: "plan", name: "Plan" },
							{ value: "bypass", name: "Bypass Permissions" },
						],
					},
				]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		const trigger = screen.getByRole("button", { name: "Model mode for the next turn" });
		expect(trigger).toHaveTextContent("Chat mode");
		expect(trigger).not.toHaveTextContent("Agent Mode");
		expect(screen.getByRole("button", { name: "Chat mode" })).toHaveTextContent(
			"Bypass Permissions",
		);
	});

	it("keeps an unclassified option reachable when a mode picker is the only other control", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[
					CURSOR_MODES,
					{
						id: "verbosity",
						name: "Verbosity",
						type: "select",
						currentValue: "high",
						choices: [
							{ value: "low", name: "Low" },
							{ value: "high", name: "High" },
						],
					},
				]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model mode for the next turn" })).toHaveTextContent(
			"Agent",
		);
		const extra = screen.getByRole("button", { name: "Verbosity" });
		expect(extra).toHaveTextContent("High");
		await user.click(extra);
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toBeInTheDocument();
	});

	it("disables the standalone mode trigger and a lone extra while a change is in flight", () => {
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[
					CURSOR_MODES,
					{
						id: "verbosity",
						name: "Verbosity",
						type: "select",
						currentValue: "high",
						choices: [{ value: "low", name: "Low" }],
					},
				]}
				configPending
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model mode for the next turn" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Verbosity" })).toBeDisabled();
	});

	it("offers exactly one execution control and no provider approval picker", () => {
		render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODELS, CURSOR_MODES]}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		expect(screen.getAllByRole("button", { name: "Model mode for the next turn" })).toHaveLength(1);
		expect(screen.queryByRole("button", { name: "Mode" })).not.toBeInTheDocument();
		expect(screen.queryByRole("switch", { name: "Plan Mode" })).not.toBeInTheDocument();
	});

	it("does not render a duplicate Plan pill in unified mode when the standalone picker is on Plan", () => {
		const agentSwitch = { projectId: "p", onPendingChange: vi.fn() };
		const { rerender } = render(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{}}
				configOptions={[CURSOR_MODELS, { ...CURSOR_MODES, currentValue: "plan" }]}
				onChange={vi.fn()}
				onChangeConfigOption={vi.fn()}
				agentSwitch={agentSwitch}
			/>,
		);

		expect(screen.getByRole("button", { name: "Model mode for the next turn" })).toHaveTextContent("Plan");
		expect(screen.queryByRole("button", { name: "Plan mode is on. Turn it off" })).not.toBeInTheDocument();

		rerender(
			<TurnSettingsBar
				harness="cursor"
				models={[]}
				settings={{ planMode: true }}
				configOptions={[CURSOR_MODELS, { ...CURSOR_MODES, currentValue: "agent" }]}
				onChange={vi.fn()}
				onChangeConfigOption={vi.fn()}
				agentSwitch={agentSwitch}
			/>,
		);

		expect(screen.getByRole("button", { name: "Plan mode is on. Turn it off" })).toBeInTheDocument();
	});
});

describe("OpenCode's live permission tiers", () => {
	// What the daemon publishes for OpenCode: AO's tiers (relabelled from the
	// injected agents) alongside OpenCode's own build and plan agents.
	const OPENCODE_MODES: ChatConfigOption = {
		id: "mode",
		name: "Session Mode",
		category: "mode",
		type: "select",
		currentValue: "ao-default",
		choices: [
			{ value: "ao-default", name: "Use agent permissions", permissionMode: "default" },
			{ value: "ao-accept-edits", name: "Accept edits", permissionMode: "accept-edits" },
			{ value: "ao-auto", name: "Auto-approve", permissionMode: "auto" },
			{ value: "ao-bypass", name: "Bypass permissions", permissionMode: "bypass-permissions" },
			{ value: "build", name: "build" },
			{ value: "plan", name: "plan" },
		],
	};

	it("returns from Plan Mode to the approval mode, not the bare agent mode", async () => {
		const user = userEvent.setup();
		const onChangeConfigOption = vi.fn();
		render(
			<TurnSettingsBar
				harness="opencode"
				models={[]}
				settings={{ approvalMode: "auto" }}
				configOptions={[{ ...OPENCODE_MODES, currentValue: "plan" }]}
				onChangeConfigOption={onChangeConfigOption}
			/>,
		);

		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		await user.click(screen.getByRole("switch", { name: "Plan Mode" }));
		expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "ao-auto" });
	});

	it("splits the catalog into a plan toggle and an approvals picker", async () => {
		const user = userEvent.setup();
		const onChangeConfigOption = vi.fn();
		render(
			<TurnSettingsBar
				harness="opencode"
				models={[]}
				settings={{}}
				configOptions={[OPENCODE_MODES]}
				onChangeConfigOption={onChangeConfigOption}
			/>,
		);

		expect(hasProviderPermissionMode([OPENCODE_MODES])).toBe(true);
		const approvals = screen.getByRole("button", { name: "Session Mode" });
		expect(approvals).toHaveTextContent("Use agent permissions");
		await user.click(approvals);
		expect(screen.getByRole("menuitemradio", { name: "Use agent permissions", checked: true })).toBeInTheDocument();
		await user.click(screen.getByRole("menuitemradio", { name: "Bypass permissions" }));
		expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "ao-bypass" });

		// build is OpenCode's agent mode, so the toggle must not invent a second one.
		await user.click(screen.getByRole("button", { name: "Model mode for the next turn" }));
		expect(screen.getByRole("switch", { name: "Plan Mode" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Agent Mode" })).not.toBeInTheDocument();
	});

	it("can switch back to the agent's permission policy", async () => {
		const user = userEvent.setup();
		const onChangeConfigOption = vi.fn();
		render(<TurnSettingsBar harness="opencode" models={[]} settings={{ approvalMode: "accept-edits" }}
			configOptions={[{ ...OPENCODE_MODES, currentValue: "ao-accept-edits" }]}
			onChangeConfigOption={onChangeConfigOption} />);
		await user.click(screen.getByRole("button", { name: "Session Mode" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Use agent permissions" }));
		expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "ao-default" });
	});
});

it("keeps Claude's concrete Manual mode even though its wire value is default", async () => {
	const user = userEvent.setup();
	const onChangeConfigOption = vi.fn();
	render(<TurnSettingsBar
		harness="claude-code"
		models={[]}
		settings={{ approvalMode: "default" }}
		configOptions={[{
			id: "mode",
			name: "Permission mode",
			category: "mode",
			type: "select",
			currentValue: "default",
			choices: [
				{ value: "default", name: "Manual", permissionMode: "default", description: "Standard behavior, prompts for dangerous operations" },
				{ value: "auto", name: "Auto", permissionMode: "auto" },
			],
		}]}
		onChangeConfigOption={onChangeConfigOption}
	/>);
	const picker = screen.getByRole("button", { name: "Permission mode" });
	expect(picker).toHaveTextContent("Manual");
	await user.click(picker);
	expect(screen.getByRole("menuitemradio", { name: "Manual" })).toHaveAttribute("aria-checked", "true");
	await user.click(screen.getByRole("menuitemradio", { name: "Manual" }));
	expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "default" });
});

describe("OpenCode-style execution modes", () => {
	const OPENCODE_MODES: ChatConfigOption = {
		id: "mode",
		name: "Mode",
		category: "mode",
		type: "select",
		currentValue: "build",
		choices: [
			{ value: "build", name: "build" },
			{ value: "plan", name: "plan" },
		],
	};

	it("does not treat build/plan as the provider's approval catalog", () => {
		expect(hasProviderPermissionMode([OPENCODE_MODES])).toBe(false);
		expect(hasProviderPermissionMode(OPTIONS)).toBe(true);
	});

	it("keeps AO's approval picker beside the plan toggle", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(
			<TurnSettingsBar
				harness="opencode"
				models={[]}
			settings={{ approvalMode: "accept-edits" }}
				configOptions={[OPENCODE_MODES]}
				onChange={onChange}
				onChangeConfigOption={vi.fn()}
			/>,
		);

		const approvals = screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(approvals).toHaveTextContent("Accept edits");
		await user.click(approvals);
		await user.click(screen.getByRole("menuitemradio", { name: "Use agent permissions" }));
		expect(onChange).toHaveBeenCalledWith({ approvalMode: "default" }, "approvalMode");
	});
});

describe("agent picker effort names", () => {
	const options = (efforts: ChatConfigOption["choices"]): ChatConfigOption[] => [
		{ id: "model", name: "Model", category: "model", type: "select", currentValue: "opus", choices: [{ value: "opus", name: "Opus 5.5" }] },
		{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "xhigh", choices: efforts },
	];
	const efforts = (choices: ChatConfigOption["choices"]) => {
		agentPicker.current = undefined;
		render(<TurnSettingsBar harness="claude-code" models={[]} settings={{}} configOptions={options(choices)}
			onChangeConfigOption={vi.fn()} agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }} />);
		const source = agentPicker.current!;
		return { rows: source.efforts, shown: source.efforts.find((effort) => effort.value === source.effort)?.label };
	};

	it("names levels the provider leaves unnamed, as the local chat and New Task do", () => {
		const { rows, shown } = efforts(["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: "" })));
		expect(rows.map((effort) => effort.label)).toEqual(["Low", "Medium", "High", "Extra high", "Max"]);
		// The level the next turn runs with is the one the composer shows.
		expect(shown).toBe("Extra high");
	});

	it("offers Claude Code's Ultracode as a mode, not an effort level", () => {
		agentPicker.current = undefined;
		const onChangeConfigOption = vi.fn();
		const ultracode = { on: false, onChange: vi.fn() };
		const choices = ["high", "xhigh", "max"].map((value) => ({ value, name: "" }));
		render(<TurnSettingsBar harness="claude-code" models={[]} settings={{}}
			configOptions={[options(choices)[0], { ...options(choices)[1], currentValue: "high" }]}
			onChangeConfigOption={onChangeConfigOption} agentSwitch={{ projectId: "p", onPendingChange: vi.fn(), ultracode }} />);
		const source = agentPicker.current!;
		expect(source.efforts.map((effort) => effort.value)).toEqual(["high", "xhigh", "max"]);
		expect(source.ultracode).toBe(false);
		// It works at any level: turning it on leaves the effort alone, and so does a level its own.
		act(() => source.onToggleUltracode?.(true));
		expect(ultracode.onChange).toHaveBeenLastCalledWith(true);
		expect(onChangeConfigOption).not.toHaveBeenCalled();
		act(() => source.onPickEffort?.("max"));
		expect(ultracode.onChange).toHaveBeenCalledTimes(1);
		expect(onChangeConfigOption).toHaveBeenLastCalledWith("effort", { value: "max" });
	});

	it("offers Ultracode on a model without Extra high", () => {
		agentPicker.current = undefined;
		render(<TurnSettingsBar harness="claude-code" models={[]} settings={{}} configOptions={options([{ value: "high", name: "High" }])}
			onChangeConfigOption={vi.fn()} agentSwitch={{ projectId: "p", onPendingChange: vi.fn(), ultracode: { on: false, onChange: vi.fn() } }} />);
		expect(agentPicker.current!.ultracode).toBe(false);
	});

	it("offers Ultracode and auto-compact when Orchestrator lists Claude Code's models", () => {
		agentPicker.current = undefined;
		const ultracode = { on: true, onChange: vi.fn() };
		render(<TurnSettingsBar harness="claude-code" settings={{ model: "opus" }} onChange={vi.fn()}
			models={[{ id: "opus", displayName: "Opus", default: true, efforts: ["high"] }]}
			agentSwitch={{ projectId: "p", onPendingChange: vi.fn(), ultracode, autoCompact: { onChange: vi.fn() } }} />);
		const source = agentPicker.current!;
		expect(source.ultracode).toBe(true);
		act(() => source.onToggleUltracode?.(false));
		expect(ultracode.onChange).toHaveBeenLastCalledWith(false);
		expect(agentPicker.autoCompact?.kind).toBe("window");
	});

	it("keeps the names a provider gives its levels", () => {
		const { rows, shown } = efforts([{ value: "default", name: "Default" }, { value: "high", name: "High" }, { value: "xhigh", name: "Xhigh" }]);
		expect(rows.map((effort) => effort.label)).toEqual(["High", "Xhigh"]);
		expect(shown).toBe("Xhigh");
	});

	it("offers unverified choices for a listed configured-gateway model with no effort metadata", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="codex"
				models={[{ id: "gateway-model", displayName: "Gateway model", default: true }]}
				catalogSource="configured"
				settings={{ model: "gateway-model" }}
				onChange={vi.fn()}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		await user.click(screen.getByRole("menuitem", { name: /^Effort/ }));

		expect(screen.getByText("Unverified — provider did not report effort levels")).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Medium" })).toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "High" })).toBeInTheDocument();
	});

	it("does not offer unverified efforts when no model is chosen and the catalog has no default", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="codex"
				models={[{ id: "model-1", displayName: "Model 1", default: false }]}
				settings={{}}
				onChange={vi.fn()}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Model and reasoning effort for the next turn" }));
		expect(screen.queryByRole("menuitem", { name: /^Effort/ })).not.toBeInTheDocument();
	});
});


describe("fixed provider agents", () => {
	it.each(["kilocode", "kiro"])("keeps AO approvals available for %s", async (harness) => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const onChangeConfigOption = vi.fn();
		const agent: ChatConfigOption = {
			id: "mode", name: "Agent", category: "agent", type: "select", currentValue: "ao",
			choices: [{ value: "ao", name: "AO" }, { value: "code", name: "Code" }],
		};
		expect(hasProviderPermissionMode([agent])).toBe(false);
		render(
			<TurnSettingsBar harness={harness} models={[]} settings={{ approvalMode: "default" }}
				configOptions={[agent]} onChange={onChange} onChangeConfigOption={onChangeConfigOption} />,
		);
		expect(screen.queryByRole("button", { name: "Agent" })).not.toBeInTheDocument();
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Auto-approve" }));
		expect(onChange).toHaveBeenCalledWith({ approvalMode: "auto" }, "approvalMode");
		expect(onChangeConfigOption).not.toHaveBeenCalled();
	});
});

describe("effort default when the provider reports none", () => {
	const acpEffort = (overrides: Partial<ChatConfigOption> = {}): ChatConfigOption => ({
		id: "effort",
		name: "Effort",
		category: "thought_level",
		type: "select",
		currentValue: "default",
		choices: [
			{ value: "default", name: "Default" },
			{ value: "low", name: "Low" },
			{ value: "medium", name: "Medium" },
			{ value: "high", name: "High" },
		],
		...overrides,
	});
	const acpModel = (currentValue: string): ChatConfigOption => ({
		id: "model",
		name: "Model",
		category: "model",
		type: "select",
		currentValue,
		choices: [
			{ value: "a", name: "Model A" },
			{ value: "b", name: "Model B" },
		],
	});
	const bar = (options: ChatConfigOption[], extra: Partial<Parameters<typeof TurnSettingsBar>[0]> = {}) => (
		<TurnSettingsBar harness="claude-code" settings={{}} models={[]} onChange={vi.fn()} configOptions={options} {...extra} />
	);

	it("sets a middle level on a new conversation whose default names no level", () => {
		const change = vi.fn();
		render(bar([acpEffort()], { onChangeConfigOption: change, autoSelectEffortOnOpen: true }));
		expect(change).toHaveBeenCalledTimes(1);
		expect(change).toHaveBeenCalledWith("effort", { value: "medium" });
	});

	it("does not change an existing conversation just by opening it", () => {
		const change = vi.fn();
		render(bar([acpEffort()], { onChangeConfigOption: change }));
		expect(change).not.toHaveBeenCalled();
	});

	it("sets a level once the user chooses another model, even in an existing conversation", () => {
		const change = vi.fn();
		const view = render(bar([acpModel("a"), acpEffort()], { onChangeConfigOption: change }));
		expect(change).not.toHaveBeenCalled();
		view.rerender(bar([acpModel("b"), acpEffort()], { onChangeConfigOption: change }));
		expect(change).toHaveBeenCalledTimes(1);
		expect(change).toHaveBeenCalledWith("effort", { value: "medium" });
	});

	it("selects a level again when the user returns to the first model", () => {
		const change = vi.fn();
		const view = render(bar([acpModel("a"), acpEffort()], { onChangeConfigOption: change }));
		view.rerender(bar([acpModel("b"), acpEffort()], { onChangeConfigOption: change }));
		view.rerender(bar([acpModel("a"), acpEffort()], { onChangeConfigOption: change }));
		expect(change).toHaveBeenCalledTimes(2);
	});

	it("leaves the provider in charge when its default names a level", () => {
		const change = vi.fn();
		render(bar([acpEffort({
			choices: [{ value: "default", name: "Default", description: "High" }, { value: "low", name: "Low" }, { value: "high", name: "High" }],
		})], { onChangeConfigOption: change, autoSelectEffortOnOpen: true }));
		expect(change).not.toHaveBeenCalled();
	});

	it("does not override an effort that is already chosen", () => {
		const change = vi.fn();
		render(bar([acpEffort({ currentValue: "low" })], { onChangeConfigOption: change, autoSelectEffortOnOpen: true }));
		expect(change).not.toHaveBeenCalled();
	});

	it("does not set anything while the controls are disabled", () => {
		const change = vi.fn();
		render(bar([acpEffort()], { onChangeConfigOption: change, autoSelectEffortOnOpen: true, disabled: true }));
		expect(change).not.toHaveBeenCalled();
	});

	it("selects a middle level in the native model menu on a new conversation", () => {
		const onChange = vi.fn();
		render(<TurnSettingsBar harness="claude-code" onChange={onChange} settings={{ model: "m1" }} autoSelectEffortOnOpen
			models={[{ id: "m1", displayName: "Model", default: true, efforts: ["low", "medium", "high"] }]} />);
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith({ model: "m1", reasoningEffort: "medium" });
	});

	it("keeps the native provider default when it is one of the levels", () => {
		const onChange = vi.fn();
		render(<TurnSettingsBar harness="claude-code" onChange={onChange} settings={{ model: "m1" }} autoSelectEffortOnOpen
			models={[{ id: "m1", displayName: "Model", default: true, efforts: ["low", "medium", "high"], defaultEffort: "high" }]} />);
		expect(onChange).not.toHaveBeenCalled();
	});
});

it("presents Antigravity model variants as Codex-style model and effort choices with one approval picker", async () => {
	const user = userEvent.setup();
	const onChangeConfigOption = vi.fn();
	const options: ChatConfigOption[] = [
		{ id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-3.8-flash-high", choices: [
			{ value: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
			{ value: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
			{ value: "gemini-3.8-pro-low", name: "Gemini 3.8 Pro (Low)" },
			{ value: "gemini-3.8-pro-high", name: "Gemini 3.8 Pro (High)" },
		] },
		{ id: "execution_mode", name: "Agent Mode", category: "mode", type: "select", currentValue: "agent", choices: [{ value: "agent", name: "Agent Mode" }] },
		{ id: "session_mode", name: "Session Mode", type: "select", currentValue: "default", choices: [{ value: "default", name: "Session Mode" }] },
		{ id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "auto_edit", choices: [
			{ value: "default", name: "Use agent permissions", permissionMode: "default" },
			{ value: "auto_edit", name: "Accept edits", permissionMode: "accept-edits" },
			{ value: "yolo", name: "Auto-approve", permissionMode: "auto" },
			{ value: "agent", name: "Agent Mode" },
		] },
	];
	render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode: "accept-edits" }} configOptions={options} onChangeConfigOption={onChangeConfigOption} />);
	expect(screen.queryByRole("button", { name: "Session Mode" })).not.toBeInTheDocument();
	const model = screen.getByRole("button", { name: "Model and reasoning effort for the next turn" });
	expect(screen.queryByRole("button", { name: "Model mode for the next turn" })).not.toBeInTheDocument();
	expect(model).toHaveTextContent("Gemini 3.8 Flash High");
	await user.click(model);
	await user.keyboard("{ArrowDown}{ArrowRight}");
	await user.click(await screen.findByRole("menuitemradio", { name: "Gemini 3.8 Pro" }));
	expect(onChangeConfigOption).toHaveBeenCalledWith("model", { value: "gemini-3.8-pro-high" });
	await user.click(model);
	await user.keyboard("{ArrowDown}{ArrowDown}{ArrowRight}");
	await user.click(await screen.findByRole("menuitemradio", { name: "Low" }));
	expect(onChangeConfigOption).toHaveBeenCalledWith("model", { value: "gemini-3.8-flash-low" });
	await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
	expect(screen.queryByRole("menuitemradio", { name: "Use agent permissions" })).not.toBeInTheDocument();
	expect(screen.queryByRole("menuitemradio", { name: "Agent Mode" })).not.toBeInTheDocument();
	await user.click(screen.getByRole("menuitemradio", { name: "Ask for approval" }));
	expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "default" });
	await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
	await user.click(screen.getByRole("menuitemradio", { name: "Auto-approve" }));
	expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "yolo" });
	expect(options[0].choices).toHaveLength(4);
});

describe("permissions for the agent picked for the next message", () => {
	it("marks a mode the pending agent cannot run in and names the one it starts in", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{ approvalMode: "auto" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", pending: { harness: "pi" }, pendingPermissionModes: ["bypass-permissions"], onPendingChange: vi.fn() }}
			/>,
		);
		const note = "Pi can't run in Auto-approve. It will start in Bypass permissions.";
		await user.click(screen.getByRole("button", { name: note }));
		expect(screen.getByRole("note")).toHaveTextContent(note);
		expect(screen.getByRole("menuitemradio", { name: /Auto-approve/ })).toHaveAttribute("aria-disabled", "true");
		expect(screen.getByRole("menuitemradio", { name: /Bypass permissions/ })).not.toHaveAttribute("aria-disabled");
	});

	it("leaves the control as it is when the pending agent runs in the chat's mode", () => {
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{ approvalMode: "default" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", pending: { harness: "kimi" }, pendingPermissionModes: ["default"], onPendingChange: vi.fn() }}
			/>,
		);
		expect(screen.getByRole("button", { name: "Approval policy for Kimi" })).toHaveTextContent("Use agent permissions");
	});

	it("goes back to the chat's own mode when leaving an agent that needed another", () => {
		render(
			<TurnSettingsBar
				harness="pi"
				models={[]}
				settings={{ approvalMode: "bypass-permissions" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", pending: { harness: "claude-code" }, chatPermissionMode: "accept-edits", onPendingChange: vi.fn() }}
			/>,
		);
		expect(screen.getByRole("button", { name: "Approval policy for Claude Code" })).toHaveTextContent("Accept edits");
	});

	it("offers Codex only Read only when the session keeps it read-only", async () => {
		const user = userEvent.setup();
		const onPendingChange = vi.fn();
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{ approvalMode: "bypass-permissions" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", pending: { harness: "codex" }, codexReadOnly: true, onPendingChange }}
			/>,
		);
		const trigger = screen.getByRole("button", { name: "Approval policy for Codex" });
		expect(trigger).toHaveTextContent("Read only");
		await user.click(trigger);
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		expect(screen.getByRole("menuitemradio")).toHaveTextContent("Start a new session");
		await user.click(screen.getByRole("menuitemradio"));
		expect(onPendingChange).not.toHaveBeenCalled();
	});

	it.each([["sent", { readOnly: true }], ["saved by an earlier build", { approvalMode: "ask" as ApprovalMode }]])("offers a running read-only Codex no looser mode, as %s", async (_, settings) => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		render(<TurnSettingsBar harness="codex" models={[]} settings={settings} onChange={onChange} />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		expect(screen.getAllByRole("menuitemradio")).toHaveLength(1);
		await user.click(screen.getByRole("menuitemradio"));
		expect(onChange).not.toHaveBeenCalled();
	});

	it("shows the pending agent's modes in place of the running agent's own mode option", async () => {
		const user = userEvent.setup();
		const onPendingChange = vi.fn();
		const pending = { harness: "kimi" };
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{}}
				onChange={vi.fn()}
				configOptions={[{
					id: "mode", name: "Permission mode", category: "mode", type: "select", currentValue: "bypass",
					choices: [{ value: "manual", name: "Manual", permissionMode: "default" }, { value: "bypass", name: "Bypass Permissions", permissionMode: "bypass-permissions" }],
				}]}
				onChangeConfigOption={vi.fn()}
				agentSwitch={{ projectId: "p", pending, pendingPermissionModes: ["default"], onPendingChange }}
			/>,
		);
		// Claude Code's own option is gone; the control is Kimi's, and Kimi cannot bypass.
		expect(screen.queryByRole("button", { name: /Permission mode/ })).not.toBeInTheDocument();
		const note = "Kimi can't run in Bypass permissions. It will start in Use agent permissions.";
		await user.click(screen.getByRole("button", { name: note }));
		await user.click(screen.getByRole("menuitemradio", { name: /Use agent permissions/ }));
		expect(onPendingChange).toHaveBeenCalledWith({ harness: "kimi", approvalMode: "default" });
	});
});

describe("composer add menu", () => {
	it("leaves Fast mode to the agent picker and keeps the other switches", async () => {
		const onChangeConfigOption = vi.fn();
		render(
			<OptionMenu open>
				<OptionMenuTrigger>Add</OptionMenuTrigger>
				<OptionMenuContent>
					<ComposerModeItems
						configOptions={[...OPTIONS, { id: "web", name: "Web search", type: "boolean", currentBoolean: false, choices: [] }]}
						settings={{ model: "opus", fastMode: true }}
						onChange={vi.fn()}
						onChangeConfigOption={onChangeConfigOption}
					/>
				</OptionMenuContent>
			</OptionMenu>,
		);
		const rows = screen.getAllByRole("menuitem").map((row) => row.textContent);
		expect(rows).toEqual(["Plan modeTurn plan mode on", "Web searchTurn web search on"]);
		expect(screen.queryByText("Fast mode")).not.toBeInTheDocument();
	});
});

describe("Don't Ask's mark", () => {
	it("draws Don't Ask with its own shield, and Manual with the hand", async () => {
		const user = userEvent.setup();
		const modes: ChatConfigOption[] = [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "dontAsk", choices: [
			{ value: "default", name: "Manual", permissionMode: "default" },
			{ value: "dontAsk", name: "Don't Ask" },
		] }];
		render(<TurnSettingsBar harness="claude-code" models={[]} settings={{}} configOptions={modes}
			onChangeConfigOption={vi.fn()} agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }} />);
		const trigger = screen.getByRole("button", { name: "Mode" });
		expect(trigger.querySelector(".icon-shield-x")).not.toBeNull();
		await user.click(trigger);
		expect(screen.getByRole("menuitemradio", { name: /Don't Ask/ }).querySelector(".icon-shield-x")).not.toBeNull();
		expect(screen.getByRole("menuitemradio", { name: /Manual/ }).querySelector(".icon-hand")).not.toBeNull();
	});
});

// agy acp has no mode that never asks, so AO runs its auto tiers in accept-edits,
// and the daemon adds an Auto-approve choice that sets AO's approval.
describe("agy acp approval under AO's auto tiers", () => {
	const agyACPMode = (currentValue: string, ...extra: ChatConfigOption["choices"]): ChatConfigOption => ({
		id: "mode", name: "Mode", category: "mode", type: "select", currentValue,
		choices: [
			{ value: "default", name: "Default", permissionMode: "default" },
			{ value: "accept-edits", name: "Accept edits", permissionMode: "accept-edits" },
			...extra,
		],
	});
	const aoAutoApprove = { value: "ao-auto-approve", name: "Auto-approve", permissionMode: "auto" as const };
	const agyAuto = { value: "auto", name: "Auto-approve", permissionMode: "auto" as const };

	// Local chats and the New chat page pass no onChange once the agent reports its modes.
	it.each(["auto", "bypass-permissions"] as const)("shows %s as Auto-approve rather than the echoed accept-edits", (approvalMode) => {
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode }}
			configOptions={[agyACPMode("accept-edits", aoAutoApprove)]} onChangeConfigOption={vi.fn()} />);
		expect(screen.getByRole("button", { name: "Approval policy for the next turn" })).toHaveTextContent("Auto-approve");
	});

	it("shows Auto-approve and remembers auto while agy still reports the mode it had before the pick", async () => {
		const user = userEvent.setup();
		const remember = vi.fn();
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode: "auto" }}
			configOptions={[agyACPMode("default", aoAutoApprove)]} onChangeConfigOption={vi.fn()} onRememberPermissions={remember} />);
		const picker = screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(picker).toHaveTextContent("Auto-approve");
		await user.click(picker);
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith("auto");
	});

	it.each(["auto", "bypass-permissions"] as const)("lists agy acp's own auto once, as the %s session's tier", async (approvalMode) => {
		const user = userEvent.setup();
		const remember = vi.fn();
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode }}
			configOptions={[agyACPMode("accept-edits", agyAuto, { value: "plan", name: "Plan" })]}
			onChangeConfigOption={vi.fn()} onRememberPermissions={remember} />);
		const picker = screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(picker).toHaveTextContent("Auto-approve");
		await user.click(picker);
		expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Ask for approval", "Accept edits", "Auto-approve"]);
		await user.click(screen.getByRole("menuitem", { name: /Remember for this project/ }));
		expect(remember).toHaveBeenCalledWith(approvalMode);
	});

	it("sends the Auto-approve pick to the daemon in a local chat", async () => {
		const user = userEvent.setup();
		const onChangeConfigOption = vi.fn();
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode: "accept-edits" }}
			configOptions={[agyACPMode("accept-edits", aoAutoApprove)]} onChangeConfigOption={onChangeConfigOption} />);
		const picker = screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(picker).toHaveTextContent("Accept edits");
		await user.click(picker);
		await user.click(screen.getByRole("menuitemradio", { name: "Auto-approve" }));
		expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "ao-auto-approve" });
	});

	// The picker may still show another mode, such as an unlabelled one agy reports.
	it.each(["auto", "bypass-permissions"] as const)("reports an Auto-approve pick in a Cloud chat already on %s, without asking agy for accept-edits", async (approvalMode) => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const onChangeConfigOption = vi.fn();
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode }}
			configOptions={[agyACPMode("custom", aoAutoApprove, { value: "custom", name: "Custom" })]} onChange={onChange} onChangeConfigOption={onChangeConfigOption} />);
		await user.click(screen.getByRole("button", { name: "Approval policy for the next turn" }));
		await user.click(screen.getByRole("menuitemradio", { name: "Auto-approve" }));
		expect(onChange).toHaveBeenCalledWith({ approvalMode }, "approvalMode");
		expect(onChangeConfigOption).not.toHaveBeenCalled();
	});

	it("picks AO's auto approval in a Cloud chat, and the provider mode for the others", async () => {
		const user = userEvent.setup();
		const onChange = vi.fn();
		const onChangeConfigOption = vi.fn();
		render(<TurnSettingsBar harness="agy" models={[]} settings={{ approvalMode: "accept-edits" }}
			configOptions={[agyACPMode("accept-edits", aoAutoApprove)]} onChange={onChange} onChangeConfigOption={onChangeConfigOption} />);
		const picker = screen.getByRole("button", { name: "Approval policy for the next turn" });
		await user.click(picker);
		await user.click(screen.getByRole("menuitemradio", { name: "Auto-approve" }));
		expect(onChange).toHaveBeenCalledWith({ approvalMode: "auto" }, "approvalMode");
		expect(onChangeConfigOption).not.toHaveBeenCalled();
		await user.click(picker);
		await user.click(screen.getByRole("menuitemradio", { name: "Ask for approval" }));
		expect(onChangeConfigOption).toHaveBeenCalledWith("mode", { value: "default" });
	});

	it("checks Auto-approve and describes full auto-approval when an agy session uses AO's approval picker in bypass-permissions", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="agy"
				models={[]}
				settings={{ approvalMode: "bypass-permissions" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", onPendingChange: vi.fn() }}
			/>,
		);
		const picker = screen.getByRole("button", { name: "Approval policy for the next turn" });
		expect(picker).toHaveTextContent("Auto-approve");
		await user.click(picker);
		const autoRow = screen.getByRole("menuitemradio", { name: /Auto-approve/ });
		expect(autoRow).toHaveAttribute("aria-checked", "true");
		expect(autoRow).toHaveTextContent("Edits files and runs commands without asking");
	});

	it("shows agy's own tiers when switching a bypass chat to agy, with Auto-approve on", async () => {
		const user = userEvent.setup();
		render(
			<TurnSettingsBar
				harness="claude-code"
				models={[]}
				settings={{ approvalMode: "bypass-permissions" }}
				onChange={vi.fn()}
				agentSwitch={{ projectId: "p", pending: { harness: "agy" }, onPendingChange: vi.fn() }}
			/>,
		);
		const picker = screen.getByRole("button", { name: /^Approval policy for / });
		expect(picker).toHaveTextContent("Auto-approve");
		await user.click(picker);
		expect(screen.queryByRole("menuitemradio", { name: /Bypass permissions/ })).not.toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: /Ask for approval/ })).toBeInTheDocument();
		const autoRow = screen.getByRole("menuitemradio", { name: /Auto-approve/ });
		expect(autoRow).toHaveAttribute("aria-checked", "true");
		expect(autoRow).toHaveTextContent("Edits files and runs commands without asking");
	});
});
