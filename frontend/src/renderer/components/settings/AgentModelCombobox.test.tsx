import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import { AgentModelCombobox, buildModelSearchIndex, searchModelIndex } from "./AgentModelCombobox";

function renderCombobox(
	models: React.ComponentProps<typeof AgentModelCombobox>["models"],
	overrides: Partial<React.ComponentProps<typeof AgentModelCombobox>> = {},
) {
	const onChange = vi.fn();
	const onCustom = vi.fn();
	const view = render(
		<AgentModelCombobox
			aria-label="Worker model"
			value=""
			models={models}
			catalogLoaded={overrides.catalogLoaded ?? true}
			allowCustom
			onChange={onChange}
			onCustom={onCustom}
			{...overrides}
		/>,
	);
	return { ...view, onChange, onCustom };
}

describe("AgentModelCombobox", () => {
	beforeEach(() => window.localStorage.clear());

	describe.each(["local", "cloud"])("%s model search", (scope) => {
		const cloud = scope === "cloud";
		const models = [
			{ id: "alpha-old", label: "Alpha Old", unavailableReason: "Unavailable", requiresVersion: cloud ? undefined : "2.1.280" },
			{ id: "alpha-new", label: "Alpha New" },
			{ id: "alpha-last", label: "Alpha Last" },
			{ id: "beta", label: "Beta" },
			{ id: "gamma", label: "Gamma" },
		];
		const props = {
			"aria-label": "Worker model",
			value: "",
			agentId: "claude-code",
			hostId: cloud ? undefined : "device",
			models,
			compact: cloud,
			allowCustom: cloud,
		};

		it("skips unavailable matches and adjacent actions for arrows and Enter", async () => {
			const user = userEvent.setup();
			const { onChange } = renderCombobox(models, props);
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			const search = screen.getByRole("searchbox");
			await user.type(search, "alpha");
			expect(screen.getByRole("menuitem", { name: /Alpha Old/ })).toHaveAttribute("aria-disabled", "true");
			await user.keyboard("{ArrowDown}");
			expect(screen.getByRole("menuitem", { name: "Alpha New" })).toHaveFocus();
			await user.keyboard("{ArrowUp}");
			expect(search).toHaveFocus();
			await user.keyboard("{ArrowUp}");
			expect(screen.getByRole("menuitem", { name: "Alpha Last" })).toHaveFocus();
			await user.tab({ shift: true });
			expect(search).toHaveFocus();
			fireEvent.keyDown(search, { key: "Enter", isComposing: true });
			expect(onChange).not.toHaveBeenCalled();
			await user.keyboard("{Enter}");
			expect(onChange).toHaveBeenCalledExactlyOnceWith("alpha-new");
		});

		it("keeps all-disabled results inert and recovers after filtering and a catalog change", async () => {
			const user = userEvent.setup();
			const { onChange, onCustom, rerender } = renderCombobox(models, props);
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			const search = screen.getByRole("searchbox");
			await user.type(search, "alpha-old");
			await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
			expect(search).toHaveFocus();
			expect(onChange).not.toHaveBeenCalled();
			expect(onCustom).not.toHaveBeenCalled();
			await user.clear(search);
			await user.type(search, "alpha");
			await user.keyboard("{ArrowDown}");
			const disabled = [models[0], { ...models[1], unavailableReason: "Offline" }];
			rerender(<AgentModelCombobox {...props} models={disabled} onChange={onChange} onCustom={onCustom} />);
			expect(search).toHaveFocus();
			expect(search).toHaveValue("alpha");
			fireEvent.pointerOut(screen.getByRole("menuitem", { name: /Alpha Old/ }), {
				pointerType: "mouse",
				relatedTarget: screen.getByRole("menu"),
			});
			expect(search).toHaveFocus();
			await user.keyboard("{Enter}");
			expect(onChange).not.toHaveBeenCalled();
			rerender(<AgentModelCombobox {...props} models={[models[2]]} onChange={onChange} onCustom={onCustom} />);
			await user.keyboard("{Enter}");
			expect(onChange).toHaveBeenCalledExactlyOnceWith("alpha-last");
		});

		it("keeps refresh separate from Enter and retries after a synchronous failure", async () => {
			const user = userEvent.setup();
			const onRefresh = vi.fn().mockImplementationOnce(() => { throw new Error("Offline"); });
			const { onChange, onCustom } = renderCombobox(models, { ...props, onRefresh });
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			const search = screen.getByRole("searchbox");
			await user.type(search, "missing");
			await user.tab();
			expect(screen.getByRole("menuitem", { name: "Refresh models" })).toHaveFocus();
			await user.keyboard("{Enter}");
			expect(screen.getByRole("menuitem", { name: "Retry refresh" })).toBeVisible();
			await user.keyboard("{ArrowDown}");
			expect(screen.getByRole("menuitem", { name: "Retry refresh" })).toHaveFocus();
			await user.keyboard("{Enter}");
			expect(screen.queryByText("Retry refresh")).not.toBeInTheDocument();
			await user.click(search);
			await user.keyboard("{Enter}");
			expect(onRefresh).toHaveBeenCalledTimes(2);
			expect(onChange).not.toHaveBeenCalled();
			if (cloud) expect(onCustom).toHaveBeenCalledExactlyOnceWith("missing");
			else expect(onCustom).not.toHaveBeenCalled();
		});

		it.each(["Model-A", "model-a"])("selects the exact case of %s before enabled partial matches", async (id) => {
			const user = userEvent.setup();
			const choices = [{ id, label: "Exact" }, { id: id === "Model-A" ? "model-a" : "Model-A", label: "Other" }, ...models];
			const { onChange } = renderCombobox(choices, { ...props, models: choices });
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			await user.click(screen.getByRole("searchbox"));
			await user.paste(id);
			await user.keyboard("{Enter}");
			expect(onChange).toHaveBeenCalledExactlyOnceWith(id);
		});

		it("keeps enabled partial matches accessible when the exact ID is disabled", async () => {
			const user = userEvent.setup();
			const choices = [...models, { id: "alpha-old-plus", label: "Alpha Plus" }];
			const { onChange } = renderCombobox(choices, { ...props, models: choices });
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			await user.type(screen.getByRole("searchbox"), "alpha-old");
			expect(screen.getByRole("menuitem", { name: /Alpha Old/ })).toHaveAttribute("aria-disabled", "true");
			await user.keyboard("{Enter}");
			expect(onChange).toHaveBeenCalledExactlyOnceWith("alpha-old-plus");
		});

		it("keeps an enabled result reachable beyond 50 unavailable matches", async () => {
			const user = userEvent.setup();
			const choices = [
				...Array.from({ length: 50 }, (_, i) => ({ id: `test-${i}`, label: `Test ${i}`, unavailableReason: "Unavailable" })),
				{ id: "test-ready", label: "Test ready" },
			];
			const { onChange } = renderCombobox(choices, { ...props, models: choices });
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			await user.type(screen.getByRole("searchbox"), "test");
			await user.keyboard("{ArrowDown}");
			expect(screen.getByRole("menuitem", { name: "Test ready" })).toHaveFocus();
			await user.keyboard("{Enter}");
			expect(onChange).toHaveBeenCalledExactlyOnceWith("test-ready");
		});

		it("restores keyboard selection after refresh replaces the focused action", async () => {
			const user = userEvent.setup();
			const request = Promise.withResolvers<void>();
			const onRefresh = () => request.promise;
			const { rerender, onChange, onCustom } = renderCombobox(models, { ...props, onRefresh });
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			const search = screen.getByRole("searchbox");
			await user.type(search, "delta");
			await user.tab();
			await user.keyboard("{Enter}");
			const updated = [...models, { id: "delta-new", label: "Delta" }];
			rerender(<AgentModelCombobox {...props} models={updated} onChange={onChange} onCustom={onCustom} onRefresh={onRefresh} />);
			await act(async () => request.resolve());
			expect(search).toHaveFocus();
			await user.keyboard("{ArrowDown}{Enter}");
			expect(onChange).toHaveBeenCalledExactlyOnceWith("delta-new");
			expect(onCustom).not.toHaveBeenCalled();
		});

		it("keeps search focused when clearing the query after the catalog shrinks", async () => {
			const user = userEvent.setup();
			const fixed = { ...props, allowCustom: false };
			const { rerender, onChange } = renderCombobox(models, fixed);
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			const search = screen.getByRole("searchbox");
			await user.type(search, "b");
			rerender(<AgentModelCombobox {...fixed} models={models.slice(0, 4)} onChange={onChange} />);
			await user.keyboard("{Backspace}");
			expect(search).toHaveFocus();
			await user.keyboard("beta{Enter}");
			expect(onChange).toHaveBeenCalledExactlyOnceWith("beta");
		});

		it("ignores an aborted refresh, then reports a real failure and allows retry", async () => {
			const user = userEvent.setup();
			const pending = Promise.withResolvers<void>();
			const onRefresh = vi.fn().mockReturnValueOnce(pending.promise)
				.mockRejectedValueOnce(new DOMException("Request timed out", "TimeoutError"))
				.mockResolvedValueOnce(undefined);
			const { onChange, onCustom } = renderCombobox(models, { ...props, onRefresh });
			await user.click(screen.getByRole("button", { name: "Worker model" }));
			const search = screen.getByRole("searchbox");
			await user.type(search, "missing");
			const refresh = () => screen.getByRole("menuitem", { name: "Refresh models" });
			await user.click(refresh());
			const controller = new AbortController();
			controller.abort();
			await act(async () => pending.reject(controller.signal.reason));
			expect(screen.queryByText("Retry refresh")).not.toBeInTheDocument();
			expect(search).toHaveValue("missing");
			await user.click(refresh());
			await user.click(await screen.findByRole("menuitem", { name: "Retry refresh" }));
			expect(screen.queryByText("Retry refresh")).not.toBeInTheDocument();
			expect(onRefresh).toHaveBeenCalledTimes(3);
			expect(onChange).not.toHaveBeenCalled();
			expect(onCustom).not.toHaveBeenCalled();
		});

		it("isolates pending refreshes when switching scopes and ignores the old rejection", async () => {
			const user = userEvent.setup();
			const old = Promise.withResolvers<void>();
			const next = Promise.withResolvers<void>();
			const picker = (environment: string, request: Promise<void>) => (
				<AgentModelCombobox
					{...props}
					allowCustom={environment === "cloud"}
					hostId={environment === "local" ? "device" : undefined}
					onChange={vi.fn()}
					onCustom={vi.fn()}
					onRefresh={() => request}
				/>
			);
			const { rerender } = render(picker(scope, old.promise));
			const open = async () => {
				await user.click(screen.getByRole("button", { name: "Worker model" }));
				const search = screen.getByRole("searchbox");
				expect(search).toHaveValue("");
				await user.type(search, "missing");
				await user.click(screen.getByRole("menuitem", { name: "Refresh models" }));
			};
			await open();
			rerender(picker(cloud ? "local" : "cloud", next.promise));
			expect(screen.queryByRole("menu")).not.toBeInTheDocument();
			await open();
			await act(async () => old.reject(new Error("Previous scope failed")));
			expect(screen.queryByText("Retry refresh")).not.toBeInTheDocument();
			expect(screen.getByRole("menuitem", { name: /Refreshing/ })).toHaveAttribute("aria-disabled", "true");
			await act(async () => next.resolve());
			expect(screen.getByRole("menuitem", { name: "Refresh models" })).not.toHaveAttribute("aria-disabled");
		});
	});

	it("shows resolved effort beside the model and keeps effort in the menu", async () => {
		function Picker() {
			const [model, setModel] = useState("capable");
			const [effort, setEffort] = useState("high");
			return <AgentModelCombobox aria-label="Worker model" value={model}
				models={[
					{ id: "capable", label: "Capable", efforts: ["low", "high"] },
					{ id: "plain", label: "Plain", efforts: ["default", "low"], defaultEffort: "low" },
				]}
				catalogLoaded={true}
				onChange={setModel} onCustom={setModel} compact
				tuning={{ effort, onEffortChange: setEffort }} />;
		}
		render(<Picker />);
		const picker = screen.getByRole("button", { name: "Worker model" });
		expect(picker).toHaveTextContent("Capable");
		expect(picker).toHaveTextContent("High");
		await userEvent.click(picker);
		expect(screen.getByRole("menuitem", { name: "Capable" })).toHaveAttribute("aria-current", "true");
		expect(screen.getByRole("menuitem", { name: /Reasoning effort/ })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Plain" }));
		expect(picker).toHaveTextContent("Plain · Low");
		expect(screen.queryByRole("menuitemradio", { name: "High" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Provider default" })).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitemradio", { name: "Default" })).not.toBeInTheDocument();
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toHaveAttribute("aria-checked", "true");
		await userEvent.hover(screen.getByRole("menuitem", { name: "Capable" }));
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toBeInTheDocument();
		await userEvent.hover(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(screen.getByRole("menuitemradio", { name: "Low" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(picker).toHaveTextContent("Plain · Low");
		expect(screen.queryByRole("menuitem", { name: "Plain" })).not.toBeInTheDocument();
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: /Reasoning effort/ }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(picker).toHaveTextContent("Plain");
		expect(picker).toHaveTextContent("Low");
	});

	// Catalogs that route through several providers repeat a model's name, and a
	// compact menu otherwise shows only that name: the rows read the same.
	it("tells same-named models apart in a compact menu", async () => {
		const { onChange } = renderCombobox([
			{ id: "deepseek/deepseek-v4-pro", label: "deepseek-v4-pro", provider: "deepseek" },
			{ id: "venice/deepseek-v4-pro", label: "deepseek-v4-pro", provider: "venice" },
			{ id: "fireworks/accounts/fireworks/models/kimi", label: "kimi", provider: "fireworks" },
			{ id: "fireworks/accounts/team/models/kimi", label: "kimi", provider: "fireworks" },
			{ id: "venice/only-here", label: "only-here", provider: "venice" },
		], { compact: true });

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));

		// A shared name shows its provider.
		await userEvent.click(screen.getByRole("menuitem", { name: /deepseek-v4-pro\s*venice/ }));
		expect(onChange).toHaveBeenCalledWith("venice/deepseek-v4-pro");
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.getByRole("menuitem", { name: /deepseek-v4-pro\s*deepseek$/ })).toBeInTheDocument();
		// Where the provider repeats too, the full ID is what differs.
		expect(screen.getByRole("menuitem", { name: /kimi\s*fireworks\/accounts\/team\/models\/kimi/ })).toBeInTheDocument();
		// A long ID wraps too, or the part that differs would be cut off again.
		const detail = screen.getByText("fireworks/accounts/team/models/kimi");
		expect(detail).toHaveClass("wrap-anywhere");
		expect(detail).not.toHaveClass("truncate");
		// A name that appears once stays on its own, with the full ID on hover.
		const unique = screen.getByRole("menuitem", { name: "only-here" });
		expect(unique).toBeInTheDocument();
		expect(screen.getByText("only-here")).toHaveAttribute("title", "venice/only-here");
	});

	it("names the provider on the closed picker when the picked model's name is shared", () => {
		const models = [
			{ id: "deepseek/deepseek-v4-pro", label: "deepseek-v4-pro", provider: "deepseek" },
			{ id: "venice/deepseek-v4-pro", label: "deepseek-v4-pro", provider: "venice" },
			{ id: "venice/only-here", label: "only-here", provider: "venice" },
		];
		const { unmount } = renderCombobox(models, { compact: true, value: "venice/deepseek-v4-pro" });
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("deepseek-v4-pro (venice)");
		unmount();
		renderCombobox(models, { compact: true, value: "venice/only-here" });
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent(/^only-here$/);
	});

	it("names the provider on the closed picker for a shared name whose ID has no slash", () => {
		const { unmount } = renderCombobox([
			{ id: "local-a", label: "Shared", provider: "alpha" },
			{ id: "local-b", label: "Shared", provider: "beta" },
		], { compact: true, value: "local-b" });
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("Shared (beta)");
		unmount();
		// Aliases with nothing but their ID to tell them apart keep the plain name.
		renderCombobox([
			{ id: "default", label: "Shared" },
			{ id: "alias", label: "Shared" },
		], { compact: true, value: "alias" });
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent(/^Shared$/);
	});

	// Long names often differ only at the end ("…-large-flash", "…-large-v2"),
	// which a narrow menu cuts off, so a compact row wraps instead.
	it("wraps a long model name in a compact menu instead of cutting it off", async () => {
		renderCombobox([
			{ id: "venice/abliterated-model-large-flash", label: "abliterated-model-large-flash", provider: "venice" },
		], { compact: true });

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));

		const name = screen.getByText("abliterated-model-large-flash");
		expect(name).toHaveClass("wrap-anywhere");
		expect(name).not.toHaveClass("truncate");
	});

	it("disables a model the installed CLI is too old for and explains the fix", async () => {
		const { onChange } = renderCombobox([
			{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
			{
				id: "claude-opus-5-5",
				label: "Opus 5.5",
				requiresVersion: "2.1.280",
				unavailableReason: "Requires Claude Code 2.1.280 or newer (installed: 2.1.239). Run `claude update`, then try again.",
			},
		], { compact: true });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const gated = screen.getByRole("menuitem", { name: /Opus 5\.5/ });
		expect(gated).toHaveAttribute("aria-disabled", "true");
		expect(gated).toHaveTextContent("Requires Claude Code 2.1.280 or newer");
		await userEvent.click(gated);
		expect(onChange).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("menuitem", { name: "Sonnet 5.5" }));
		expect(onChange).toHaveBeenCalledWith("claude-sonnet-5-5");
	});

	it("offers Update Claude Code under a model that needs a newer CLI", async () => {
		const openGlobalSettings = vi.spyOn(useUiStore.getState(), "openGlobalSettings").mockImplementation(() => undefined);
		useUiStore.setState({ openGlobalSettings });
		renderCombobox([
			{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
			{ id: "claude-opus-5-5", label: "Opus 5.5", requiresVersion: "2.1.280", unavailableReason: "Requires Claude Code 2.1.280 or newer." },
		], { compact: true, agentId: "claude-code", hostId: "remote-host" });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.getByRole("menuitem", { name: /Opus 5\.5/ })).toHaveAttribute("aria-disabled", "true");
		expect(screen.getAllByRole("menuitem", { name: "Update Claude Code" })).toHaveLength(1);
		await userEvent.click(screen.getByRole("menuitem", { name: "Update Claude Code" }));
		expect(openGlobalSettings).toHaveBeenCalledWith("harness", expect.objectContaining({ hostId: "remote-host", focusAgentId: "claude-code", harnessView: "local", preserveProject: true }));
	});

	it("closes only the effort submenu on Escape", async () => {
		renderCombobox(
			[{ id: "capable", label: "Capable", efforts: ["low", "high"] }],
			{
				value: "capable",
				compact: true,
				tuning: { effort: "high", onEffortChange: vi.fn() },
			},
		);

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const effortTrigger = screen.getByRole("menuitem", { name: /Reasoning effort/ });
		act(() => effortTrigger.focus());
		await userEvent.keyboard("{ArrowRight}");
		const lowEffort = screen.getByRole("menuitemradio", { name: "Low" });
		const effortMenu = lowEffort.closest('[role="menu"]');
		await waitFor(() => expect(effortMenu).toContainElement(document.activeElement as HTMLElement));

		await userEvent.keyboard("{Escape}");

		await waitFor(() => {
			expect(screen.queryByRole("menuitemradio", { name: "Low" })).not.toBeInTheDocument();
		});
		expect(screen.getByRole("menuitem", { name: "Capable" })).toBeInTheDocument();
		expect(effortTrigger).toHaveFocus();
	});

	it("closes immediately after selecting a model without effort choices", async () => {
		function Picker() {
			const [model, setModel] = useState("");
			const [effort, setEffort] = useState("");
			return <AgentModelCombobox aria-label="Worker model" value={model}
				models={[{ id: "plain", label: "Plain" }]}
				catalogLoaded={true}
				onChange={setModel} onCustom={setModel} compact
				tuning={{ effort, onEffortChange: setEffort }} />;
		}
		render(<Picker />);
		const picker = screen.getByRole("button", { name: "Worker model" });
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitem", { name: "Plain" }));

		expect(picker).toHaveTextContent("Plain");
		expect(screen.queryByRole("menuitem", { name: "Plain" })).not.toBeInTheDocument();
	});

	it("shows the reported model without creating an override or a blank choice", async () => {
		const { onChange } = renderCombobox([{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", isDefault: true }]);
		const picker = screen.getByRole("button", { name: "Worker model" });
		expect(picker).toHaveTextContent("GPT-5.6 Sol");
		expect(onChange).not.toHaveBeenCalled();
		await userEvent.click(picker);
		expect(screen.queryByRole("menuitem", { name: "Agent default" })).not.toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "GPT-5.6 Sol" })).toBeInTheDocument();
	});

	it("applies menuClassName to the menu", async () => {
		renderCombobox([{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol" }], { menuClassName: "w-56!" });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const menu = screen.getByRole("menu");
		expect(menu).toHaveClass("w-56!");
	});

	it("hides the can't-find footer in compact menus without custom entry", async () => {
		renderCombobox([{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol" }], {
			compact: true,
			allowCustom: false,
			customModelEntry: "none",
		});
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.queryByText("Can’t find your model?")).not.toBeInTheDocument();
	});

	it("keeps the can't-find footer in non-compact menus without custom entry", async () => {
		renderCombobox([{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol" }], {
			allowCustom: false,
			customModelEntry: "none",
		});
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.getByText("Can’t find your model?")).toBeInTheDocument();
	});

	it("clears an override when the reported agent model is selected", async () => {
		const { onChange } = renderCombobox([
			{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", isDefault: true },
			{ id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
		], { value: "gpt-5.6-luna" });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT-5.6 Sol" }));
		expect(onChange).toHaveBeenCalledWith("");
	});

	it("clears an effort override when the reported agent effort is selected", async () => {
		const onEffortChange = vi.fn();
		renderCombobox([
			{ id: "capable", label: "Capable", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" },
		], { value: "capable", compact: true, tuning: { effort: "high", onEffortChange } });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		act(() => screen.getByRole("menuitem", { name: /Reasoning effort/ }).focus());
		await userEvent.keyboard("{ArrowRight}");
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		expect(onEffortChange).toHaveBeenCalledWith("");
	});

	it("does not invent a concrete model for an opaque provider choice", async () => {
		const { onChange } = renderCombobox([
			{ id: "default", label: "Default (recommended)", isDefault: true },
			{ id: "sonnet", label: "Sonnet" },
		]);
		const picker = screen.getByRole("button", { name: "Worker model" });
		expect(picker).toHaveTextContent("Select model");
		expect(picker).not.toHaveTextContent("Model not reported");
		expect(onChange).not.toHaveBeenCalled();
		await userEvent.click(picker);
		expect(screen.queryByRole("menuitem", { name: /Default/ })).not.toBeInTheDocument();
		// The models are listed with none selected.
		const sonnet = screen.getByRole("menuitem", { name: "Sonnet" });
		expect(sonnet).not.toHaveAttribute("aria-current");
	});

	it("keeps the model menu closed while its owning operation is pending", async () => {
		renderCombobox([{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol" }], { disabled: true });

		const trigger = screen.getByRole("button", { name: "Worker model" });
		expect(trigger).toBeDisabled();
		await userEvent.click(trigger);
		expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
	});

	describe("Claude Code models", () => {
		const claudeModels = ["Opus 4.5", "Opus 5.5", "Opus 4.8", "Haiku 4.5", "Sonnet 4.6", "Sonnet 5", "Fable 5", "Fable 5.1"]
			.map((label) => ({ id: label.toLowerCase().replace(" ", "-"), label }));
		const menuLabels = () => screen.getAllByRole("menuitem").map((item) => item.textContent);
		const open = async (overrides: Parameters<typeof renderCombobox>[1] = {}) => {
			renderCombobox(claudeModels, { compact: true, agentId: "claude-code", ...overrides });
			await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		};

		it("lists the newest model per family, then folds the rest under Other models", async () => {
			await open();
			expect(menuLabels()).toEqual(["Fable 5.1", "Opus 5.5", "Sonnet 5", "Haiku 4.5", "Other models"]);
			await userEvent.click(screen.getByRole("menuitem", { name: "Other models" }));
			expect(menuLabels()).toEqual([
				"Fable 5.1", "Opus 5.5", "Sonnet 5", "Haiku 4.5",
				"Fable 5", "Opus 4.8", "Opus 4.5", "Sonnet 4.6",
				"Other models",
			]);
		});

		it("collapses again the next time the menu opens", async () => {
			await open({ value: "opus-5.5" });
			await userEvent.click(screen.getByRole("menuitem", { name: "Other models" }));
			expect(menuLabels()).toHaveLength(9);
			await userEvent.keyboard("{Escape}");
			await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
			expect(menuLabels()).toHaveLength(5);
		});

		it("opens expanded, without the toggle, when the selected model is older", async () => {
			await open({ value: "opus-4.5" });
			expect(screen.getByRole("menuitem", { name: "Opus 4.5" })).toBeInTheDocument();
			expect(screen.queryByRole("menuitem", { name: "Other models" })).not.toBeInTheDocument();
		});

		it("hides search while only the newest models are listed", async () => {
			await open({ allowCustom: false, customModelEntry: "none" });
			expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		});

		it("still finds other models by search once they are expanded", async () => {
			await open();
			await userEvent.click(screen.getByRole("menuitem", { name: "Other models" }));
			await userEvent.keyboard("opus 4.5");
			expect(menuLabels()).toContain("Opus 4.5");
		});

		it("leaves other agents in their reported order", async () => {
			await open({ agentId: "codex" });
			expect(menuLabels()).toEqual(claudeModels.map((model) => model.label));
		});
	});

	it("uses direct lookup and provider buckets instead of scanning the complete catalog", () => {
		const models = Array.from({ length: 1_400 }, (_, index) => ({
			id: `provider-${index % 4}/model-${index}`,
			label: `Model ${index}`,
			provider: `provider-${index % 4}`,
		}));
		const index = buildModelSearchIndex(models);

		const direct = searchModelIndex(index, "provider-3/model-1399");
		expect(direct.strategy).toBe("direct");
		expect(direct.candidateCount).toBe(1);
		expect(direct.models.map((model) => model.id)).toEqual(["provider-3/model-1399"]);

		const providerSearch = searchModelIndex(index, "provider-3/");
		expect(providerSearch.strategy).toBe("provider-index");
		expect(providerSearch.candidateCount).toBe(350);
		expect(providerSearch.models).toHaveLength(350);
		expect(providerSearch.models.every((model) => model.provider === "provider-3")).toBe(true);
	});

	it.each([
		["Caf\u00e9 Pro", "Cafe\u0301 Pro"],
		["Cafe\u0301 Pro", "Caf\u00e9 Pro"],
	])("finds %s when searching for %s and selects the original ID", async (label, query) => {
		const user = userEvent.setup();
		const id = "synthetic/cafe\u0301-pro";
		const { onChange } = renderCombobox([{ id, label }]);
		await user.click(screen.getByRole("button", { name: "Worker model" }));
		await user.click(screen.getByRole("searchbox", { name: "Search worker model" }));
		await user.paste(query);
		await user.click(screen.getByRole("menuitem", { name: label }));
		expect(onChange).toHaveBeenCalledWith(id);
	});

	it("keeps canonically equivalent model IDs distinct for exact lookup", () => {
		const ids = ["synthetic/caf\u00e9-pro", "synthetic/cafe\u0301-pro"];
		const index = buildModelSearchIndex(ids.map((id) => ({ id, label: "Café Pro" })));
		for (const id of ids) {
			expect(searchModelIndex(index, id).models.map((model) => model.id)).toEqual([id]);
		}
	});

	it("renders only the first 50 models from a large cached catalog", async () => {
		const models = Array.from({ length: 1_397 }, (_, index) => ({
			id: `provider-${index % 4}/model-${index}`,
			label: `Model ${index}`,
			provider: `provider-${index % 4}`,
			isDefault: index === 0,
		}));

		renderCombobox(models);
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));

		// The first 50 catalog models. The custom-model action appears
		// only after the user types a value that does not match the catalog.
		expect(screen.getAllByRole("menuitem")).toHaveLength(50);
		expect(screen.getByText("Showing 50 of 1,397 matching models — type to narrow")).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /Model 1000/ })).not.toBeInTheDocument();
	});

	it("keeps compact catalogs free of search and result-count chrome", async () => {
		renderCombobox(
			Array.from({ length: 4 }, (_, index) => ({
				id: `gpt-${index}`,
				label: index === 3 ? "GPT Luna" : `GPT ${index}`,
				provider: "OpenAI",
			})),
			{ allowCustom: false, customModelEntry: "none" },
		);

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));

		expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		expect(screen.queryByText(/matching models/)).not.toBeInTheDocument();
	});

	it("uses the search field to enter a direct model ID for a compact catalog", async () => {
		const { onCustom } = renderCombobox([
			{ id: "gpt-5.6-sol", label: "Sol" },
			{ id: "gpt-5.6-luna", label: "Luna" },
			...Array.from({ length: 6 }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` })),
		]);

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const search = screen.getByRole("searchbox", { name: "Search worker model" });
		expect(screen.queryByRole("menuitem", { name: "Enter model ID…" })).not.toBeInTheDocument();
		await userEvent.type(search, "private/model-id");
		await userEvent.click(screen.getByRole("menuitem", { name: "Use “private/model-id” as a custom model" }));

		expect(onCustom).toHaveBeenCalledWith("private/model-id");
	});

	it("adds simple model search at five models", async () => {
		renderCombobox(
			Array.from({ length: 5 }, (_, index) => ({
				id: index === 3 ? "gpt-luna" : index === 4 ? "claude-fable" : `model-${index}`,
				label: index === 3 ? "Luna" : index === 4 ? "Fable" : `Model ${index}`,
				provider: "OpenAI",
			})),
			{ allowCustom: false },
		);

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const search = screen.getByRole("searchbox", { name: "Search worker model" });
		expect(search).toHaveAttribute("placeholder", "Search models");
		await userEvent.type(search, "fab");
		expect(screen.getByRole("menuitem", { name: "Fable" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Luna" })).not.toBeInTheDocument();
	});

	it("does not offer typed custom models when direct entry is disabled", async () => {
		renderCombobox(
			Array.from({ length: 10 }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` })),
			{ allowCustom: false },
		);

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		await userEvent.type(screen.getByRole("searchbox", { name: "Search worker model" }), "wrong-model");

		expect(screen.getByText("No matching models.")).toBeInTheDocument();
		expect(screen.queryByText(/Use .* as a custom model/)).not.toBeInTheDocument();
	});

	it("explains how configured models become available and refreshes the catalog", async () => {
		const onRefresh = vi.fn();
		renderCombobox([{ id: "configured/model", label: "Configured model" }], {
			allowCustom: false,
			customModelEntry: "configured",
			agentLabel: "OpenCode",
			onRefresh,
		});

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.getByText("Can’t find your model?")).toBeInTheDocument();
		expect(screen.getByText("Configure the model in OpenCode, then refresh.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Refresh models" }));
		expect(onRefresh).toHaveBeenCalledOnce();
	});

	it("shows refresh only after a model search misses and prevents duplicate scope refreshes", async () => {
		let finish!: () => void;
		const onRefresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
		renderCombobox(Array.from({ length: 10 }, (_, index) => ({ id: `model-${index}`, label: `Model ${index}` })), {
			onRefresh,
		});
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const search = screen.getByRole("searchbox", { name: "Search worker model" });
		expect(screen.queryByRole("menuitem", { name: "Refresh models" })).not.toBeInTheDocument();
		await userEvent.type(search, "missing-model");
		const refresh = screen.getByRole("menuitem", { name: "Refresh models" });
		expect(search.parentElement?.parentElement).toContainElement(refresh);
		expect(screen.queryByText(/Last updated/)).not.toBeInTheDocument();
		await userEvent.click(refresh);
		const busy = screen.getByRole("menuitem", { name: /Refreshing/ });
		expect(busy).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(busy);
		expect(onRefresh).toHaveBeenCalledOnce();
		finish();
		await waitFor(() => expect(screen.getByRole("menuitem", { name: "Refresh models" })).not.toHaveAttribute("aria-disabled"));
	});

	it("shows refresh when the catalog is empty", async () => {
		const onRefresh = vi.fn();
		renderCombobox([], { allowCustom: false, onRefresh });

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Refresh models" }));
		expect(onRefresh).toHaveBeenCalledOnce();
	});

	it("shows a compact retryable persisted refresh error", async () => {
		const onRefresh = vi.fn();
		renderCombobox([{ id: "cached", label: "Cached model" }], {
			onRefresh,
			refreshError: "Provider temporarily unavailable",
			retryAt: "2026-09-07T09:30:00Z",
		});
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const retry = screen.getByRole("menuitem", { name: /Retry refresh/ });
		expect(retry).toHaveAttribute("title", "Provider temporarily unavailable");
		await userEvent.click(retry);
		expect(onRefresh).toHaveBeenCalledOnce();
	});

	it("activates the retry action from the keyboard", async () => {
		const onRefresh = vi.fn();
		renderCombobox([{ id: "cached", label: "Cached model" }], { onRefresh, refreshError: "Provider temporarily unavailable" });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		screen.getByRole("menuitem", { name: /Retry refresh/ }).focus();
		await userEvent.keyboard("{Enter}");
		expect(onRefresh).toHaveBeenCalledOnce();
	});

	it("does not display a retry time when no retry is scheduled", async () => {
		renderCombobox([{ id: "cached", label: "Cached model" }], {
			refreshError: "Retries exhausted",
			retryAt: null,
		});
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.getByRole("menuitem", { name: /Retry refresh/ })).not.toHaveTextContent("·");
	});

	it("preserves a saved selection while a refreshed catalog no longer lists it", async () => {
		const view = renderCombobox([{ id: "saved-model", label: "Saved model" }], { value: "saved-model" });
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("Saved model");
		view.rerender(
			<AgentModelCombobox
				aria-label="Worker model"
				value="saved-model"
				models={[{ id: "new-model", label: "New model" }]}
				allowCustom
				onChange={view.onChange}
				onCustom={view.onCustom}
			/>,
		);
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("saved-model");
	});

	it("does not expose free text for fixed model catalogs", async () => {
		renderCombobox([{ id: "account/model", label: "Account model" }], {
			allowCustom: false,
			customModelEntry: "none",
			onRefresh: vi.fn(),
		});

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.getByText("This model isn’t available for this account or agent version.")).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Enter model ID…" })).not.toBeInTheDocument();
	});

	it("groups a recent explicit choice immediately after current and default models", async () => {
		const models = [
			{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", provider: "OpenAI", isDefault: true },
			{ id: "gpt-5.6-terra", label: "GPT-5.6 Terra", provider: "OpenAI" },
			{ id: "gpt-5.6-luna", label: "GPT-5.6 Luna", provider: "OpenAI" },
		];
		const first = renderCombobox(models, { recentScope: "codex" });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT-5.6 Luna" }));
		first.unmount();

		renderCombobox(models, { recentScope: "codex" });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));

		const groupLabels = screen.getAllByText(/Pinned models|Recent/).map((node) => node.textContent);
		expect(groupLabels).toEqual(["Pinned models", "Recent"]);
	});

	it("shows machine IDs only when they disambiguate duplicate model names", async () => {
		renderCombobox([
			{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", provider: "OpenAI" },
			{ id: "anthropic/opus-standard", label: "Opus", provider: "Anthropic" },
			{ id: "anthropic/opus-long", label: "Opus", provider: "Anthropic" },
		]);

		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));

		expect(screen.queryByText("gpt-5.6-sol")).not.toBeInTheDocument();
		expect(screen.getByText("anthropic/opus-standard")).toBeInTheDocument();
		expect(screen.getByText("anthropic/opus-long")).toBeInTheDocument();
	});

	it("searches the full catalog and groups matching models by provider", async () => {
		const models = Array.from({ length: 100 }, (_, index) => ({
			id: `provider-${index % 2}/model-${index}`,
			label: `Model ${index}`,
			provider: `provider-${index % 2}`,
		}));
		const { onChange } = renderCombobox(models);
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		const search = screen.getByRole("searchbox", { name: "Search worker model" });
		expect(search).toHaveAttribute("placeholder", "Search models or providers");
		await userEvent.type(search, "provider-1/model-99");

		expect(screen.getByText("provider-1", { selector: "div" })).toBeInTheDocument();
		expect(screen.getByText("Showing 1 of 1 matching models")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: /Model 99/ }));
		expect(onChange).toHaveBeenCalledWith("provider-1/model-99");
	});

	it("offers the typed value as a custom model when no catalog model matches", async () => {
		const { onCustom } = renderCombobox(
			Array.from({ length: 10 }, (_, index) => ({
				id: `openai/gpt-${index}`,
				label: `GPT ${index}`,
				provider: "OpenAI",
			})),
		);
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		await userEvent.type(
			screen.getByRole("searchbox", { name: "Search worker model" }),
			"private/custom-model",
		);

		await userEvent.click(screen.getByRole("menuitem", { name: "Use “private/custom-model” as a custom model" }));
		expect(onCustom).toHaveBeenCalledWith("private/custom-model");
	});

	it("lists a Cursor model once and keeps its thinking with its effort", async () => {
		const { onChange } = renderCombobox([
			{ id: "claude-opus-4-8-high", label: "Claude Opus 4.8 High", isDefault: true },
			{ id: "claude-opus-4-8-thinking-high", label: "Claude Opus 4.8 High Thinking" },
			{ id: "gpt-5.5-high", label: "GPT-5.5 High" },
		], { agentId: "cursor", value: "claude-opus-4-8-high", compact: true, tuning: { effort: "", onEffortChange: vi.fn() } });
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		expect(screen.getAllByRole("menuitem", { name: /Claude Opus 4.8/ })).toHaveLength(1);
		expect(screen.queryByText("Fast mode")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: /Reasoning effort/ }));
		await userEvent.click(await screen.findByText("Thinking"));
		expect(onChange).toHaveBeenCalledWith("claude-opus-4-8-thinking-high");
	});

	it("shows a folded model saved with its effort apart at that effort, and keeps the two together", async () => {
		const onEffortChange = vi.fn();
		const { onChange } = renderCombobox([
			{ id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" },
		], { agentId: "agy", value: "gemini-4-neon", preserveDefaultSelection: true, tuning: { effort: "low", onEffortChange } });
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("Low");
		await userEvent.click(screen.getByRole("button", { name: "Worker model" }));
		await userEvent.click(screen.getByRole("menuitem", { name: /Reasoning effort/ }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: /High/ }));
		expect(onChange).toHaveBeenCalledWith("gemini-4-neon-high");
		expect(onEffortChange).toHaveBeenCalledWith("high");
	});

	it("shows a folded Cursor thinking model at its saved effort, not its family's default", () => {
		const onEffortChange = vi.fn();
		renderCombobox([
			{ id: "claude-4.6-opus", label: "Claude Opus 4.6", isDefault: true, efforts: ["high", "max"], defaultEffort: "high" },
			{ id: "claude-4.6-opus-thinking", label: "Claude Opus 4.6 Thinking", efforts: ["high", "max"], defaultEffort: "high" },
		], { agentId: "cursor", value: "claude-4.6-opus-thinking", preserveDefaultSelection: true, tuning: { effort: "max", onEffortChange } });
		expect(screen.getByRole("button", { name: "Worker model" })).toHaveTextContent("Max");
		expect(onEffortChange).not.toHaveBeenCalled();
	});

	it("renders an unverified effort picker for a configured gateway with no reported efforts", async () => {
		const onEffortChange = vi.fn();
		const onValidityChange = vi.fn();
		renderCombobox(
			[{ id: "glm-5", label: "GLM 5", provider: "z.ai" }],
			{
				agentId: "codex",
				value: "glm-5",
				effortPlacement: "chip",
				catalogSource: "configured",
				tuning: { effort: "", onEffortChange, onValidityChange, roleLabel: "Worker" },
			},
		);
		expect(onEffortChange).not.toHaveBeenCalled();
		expect(onValidityChange).toHaveBeenLastCalledWith(true);
		const effortButton = screen.getByRole("button", { name: "Worker Effort" });
		expect(effortButton).not.toHaveTextContent("unverified");
		await userEvent.click(effortButton);
		expect(screen.getByText("Unverified — provider did not report effort levels")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Medium" }));
		expect(onEffortChange).toHaveBeenCalledWith("medium");
	});

	it("waits for the catalog before guessing efforts for an unlisted model, while keeping a saved effort visible", async () => {
		const onEffortChange = vi.fn();
		const view = renderCombobox(
			[],
			{
				agentId: "codex",
				value: "custom-model",
				effortPlacement: "chip",
				catalogLoaded: false,
				tuning: { effort: "", onEffortChange, roleLabel: "Worker" },
			},
		);
		expect(screen.queryByRole("button", { name: "Worker Effort" })).not.toBeInTheDocument();
		view.rerender(
			<AgentModelCombobox
				aria-label="Worker model"
				agentId="codex"
				value="custom-model"
				models={[]}
				effortPlacement="chip"
				catalogLoaded={false}
				tuning={{ effort: "high", onEffortChange, roleLabel: "Worker" }}
				onChange={vi.fn()}
			/>,
		);
		expect(screen.getByRole("button", { name: "Worker Effort" })).toHaveTextContent("High");
		view.rerender(
			<AgentModelCombobox
				aria-label="Worker model"
				agentId="codex"
				value="custom-model"
				models={[]}
				effortPlacement="chip"
				catalogLoaded={true}
				tuning={{ effort: "high", onEffortChange, roleLabel: "Worker" }}
				onChange={vi.fn()}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Worker Effort" }));
		expect(screen.getByText("Unverified — provider did not report effort levels")).toBeInTheDocument();
	});

	it("does not guess efforts when no model is chosen", () => {
		renderCombobox(
			[],
			{
				agentId: "codex",
				value: "",
				effortPlacement: "chip",
				catalogLoaded: true,
				tuning: { effort: "", onEffortChange: vi.fn(), roleLabel: "Worker" },
			},
		);
		expect(screen.queryByRole("button", { name: "Worker Effort" })).not.toBeInTheDocument();
	});

	it("keeps display-only pinned models out of effort capability checks", async () => {
		const onEffortChange = vi.fn();
		const onEffortReset = vi.fn();
		const props = {
			"aria-label": "Worker model",
			agentId: "codex",
			models: [
				{ id: "listed-model", label: "Listed model", efforts: ["low", "high"] },
				{ id: "pinned-model", label: "Pinned model", note: "Not listed" },
			],
			effortModels: [{ id: "listed-model", label: "Listed model", efforts: ["low", "high"] }],
			effortPlacement: "chip" as const,
			catalogLoaded: true,
			tuning: { effort: "high", onEffortChange, onEffortReset, roleLabel: "Worker" },
			onChange: vi.fn(),
		};
		const view = render(<AgentModelCombobox {...props} value="listed-model" />);
		view.rerender(<AgentModelCombobox {...props} value="pinned-model" />);

		expect(onEffortReset).toHaveBeenCalledWith("");
		await userEvent.click(screen.getByRole("button", { name: "Worker Effort" }));
		expect(screen.getByText("Unverified — provider did not report effort levels")).toBeInTheDocument();
	});
});
