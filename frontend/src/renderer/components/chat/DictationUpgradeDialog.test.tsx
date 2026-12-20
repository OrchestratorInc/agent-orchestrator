import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dictationClient } from "../../lib/dictation-client";
import { resetDictationInstall } from "../../lib/dictation-install";
import { setDictationLanguage } from "../../lib/dictation-preferences";
import { dictationUpgradeKey, useDictationUpgrade } from "./DictationUpgradeDialog";

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), explore: vi.fn(), toast: vi.fn() }));
vi.mock("../../lib/api-client", () => ({ apiClient: api }));
vi.mock("../../stores/ui-store", () => ({
	useUiStore: { getState: () => ({ openGlobalSettings: api.explore, showGlobalToast: api.toast }) },
}));
const native = { id: "native-macos", installed: true, available: true, downloadBytes: 0 };
const model = { id: "phonon-2.5", installed: false, available: true, downloadBytes: 156181652 };
const initial = {
	selected: "native-macos",
	installing: "",
	stage: "",
	error: "",
	recording: false,
	models: [native, model],
};
const installed = { ...initial, models: [native, { ...model, installed: true }] };
const start = vi.fn();
function Harness({ scope = "chat-a" }: { scope?: string }) {
	const upgrade = useDictationUpgrade(scope);
	return (
		<>
			<button onClick={() => void upgrade.requestStart(start)}>Dictate</button>
			{upgrade.dialog}
		</>
	);
}
const authorize = vi.spyOn(dictationClient, "authorize");
beforeEach(() => {
	vi.clearAllMocks();
	resetDictationInstall();
	authorize.mockResolvedValue({ granted: true });
	localStorage.clear();
	api.GET.mockResolvedValue({ data: initial });
	api.POST.mockResolvedValue({ data: initial });
});
afterEach(() => {
	cleanup();
	resetDictationInstall();
});

it("offers a neutral choice on first use, including profiles that dismissed the old promotion", async () => {
	localStorage.setItem("ao.dictation.models-upgrade.v1", "seen");
	render(<Harness />);
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	await userEvent.click(screen.getByText("Dictate"));
	expect(await screen.findByRole("dialog")).toHaveTextContent("Choose how you dictate");
	expect(screen.getByRole("button", { name: "Use macOS dictation" })).toBeEnabled();
	expect(screen.getByRole("button", { name: "Use macOS dictation" })).toHaveAttribute("aria-current", "true");
	expect(screen.getByRole("button", { name: "Use Phonon 2.5" })).toBeEnabled();
	expect(screen.getByRole("dialog")).toHaveTextContent("156 MB");
	expect(start).not.toHaveBeenCalled();
});
it("selects macOS and starts immediately, remembering the choice", async () => {
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await userEvent.click(await screen.findByRole("button", { name: "Use macOS dictation" }));
	await waitFor(() => expect(start).toHaveBeenCalledOnce());
	expect(api.POST).toHaveBeenCalledWith("/api/v1/dictation", { body: { action: "select", model: "native-macos" } });
	expect(localStorage.getItem(dictationUpgradeKey)).toBe("seen");
	await userEvent.click(screen.getByText("Dictate"));
	await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
it("settles the macOS permission prompts once, before selecting macOS dictation", async () => {
	const order: string[] = [];
	authorize.mockImplementation(async () => {
		order.push("authorize");
		return { granted: true };
	});
	api.POST.mockImplementation(async (_path: string, init: { body: { action: string } }) => {
		order.push(init.body.action);
		return { data: initial };
	});
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await userEvent.click(await screen.findByRole("button", { name: "Use macOS dictation" }));
	await waitFor(() => expect(start).toHaveBeenCalledOnce());
	expect(order).toEqual(["authorize", "select"]);
	expect(authorize).toHaveBeenCalledOnce();
});
it("stops with the reason, and does not select or start, when macOS access is refused", async () => {
	authorize.mockResolvedValue({
		granted: false,
		message: "Allow Microphone access for Orchestrator in System Settings > Privacy & Security.",
	});
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await userEvent.click(await screen.findByRole("button", { name: "Use macOS dictation" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("Allow Microphone access for Orchestrator");
	expect(api.POST).not.toHaveBeenCalled();
	expect(start).not.toHaveBeenCalled();
	expect(localStorage.getItem(dictationUpgradeKey)).toBeNull();
	// The choices come back so access can be granted and tried again.
	expect(screen.getByRole("button", { name: "Use macOS dictation" })).toBeEnabled();
});
it("never asks for macOS access when a downloaded model is chosen", async () => {
	api.GET.mockResolvedValue({ data: { ...installed, selected: model.id } });
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await userEvent.click(await screen.findByRole("button", { name: "Use Phonon 2.5" }));
	await waitFor(() => expect(start).toHaveBeenCalledOnce());
	expect(authorize).not.toHaveBeenCalled();
});
it("offers download and exploration but no native option on Windows/Linux", async () => {
	api.GET.mockResolvedValue({ data: { ...initial, selected: model.id, models: [model] } });
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	expect(await screen.findByRole("button", { name: "Use Phonon 2.5" })).toBeEnabled();
	expect(screen.getByRole("button", { name: "Use Phonon 2.5" })).toHaveAttribute("aria-current", "true");
	expect(screen.queryByRole("button", { name: "Use macOS dictation" })).not.toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "Advanced models" }));
	expect(api.explore).toHaveBeenCalledWith("dictation", { showDictationModels: true });
	expect(start).not.toHaveBeenCalled();
});
it("preselects an engine that can run when the recommended one cannot", async () => {
	api.GET.mockResolvedValue({
		data: {
			...initial,
			selected: "",
			models: [
				{ ...model, available: false, unavailableReason: "Needs glibc 2.28 or later" },
				{ ...native, id: "handy-computer/parakeet-tdt-0.6b-v3-gguf", available: true, installed: false, downloadBytes: 600000000 },
			],
		},
	});
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	expect(await screen.findByRole("button", { name: "Use Parakeet TDT 0.6B v3" })).toHaveAttribute("aria-current", "true");
	expect(screen.getByRole("button", { name: "Use Phonon 2.5" })).not.toHaveAttribute("aria-current");
});

it("offers no English-only engine for another language", async () => {
	setDictationLanguage("de");
	try {
		api.GET.mockResolvedValue({
			data: {
				...initial,
				models: [model, { ...model, id: "phonon-2.5-en", name: "Phonon 2.5 English", languages: ["en"] }],
			},
		});
		render(<Harness />);
		await userEvent.click(screen.getByText("Dictate"));
		expect(await screen.findByRole("button", { name: "Use Phonon 2.5" })).toHaveAttribute("aria-current", "true");
		expect(screen.queryByRole("button", { name: "Use Phonon 2.5 English" })).not.toBeInTheDocument();
	} finally {
		setDictationLanguage(null);
	}
});

it("does not start dictation when the chooser is closed while a selection is still pending", async () => {
	api.GET.mockResolvedValue({ data: { ...installed, selected: model.id } });
	let reply!: (value: { data: typeof installed }) => void;
	api.POST.mockImplementation(
		() =>
			new Promise((resolve) => {
				reply = resolve;
			}),
	);
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await userEvent.click(await screen.findByRole("button", { name: "Use Phonon 2.5" }));
	await userEvent.click(screen.getByRole("button", { name: "Close" }));
	await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	reply({ data: { ...installed, selected: model.id } });
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(start).not.toHaveBeenCalled();
});
it("starts straight away with an already installed recommendation, without downloading", async () => {
	api.GET.mockResolvedValue({ data: { ...installed, selected: model.id } });
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await screen.findByText(/Already installed/);
	await userEvent.click(screen.getByRole("button", { name: "Use Phonon 2.5" }));
	await waitFor(() => expect(start).toHaveBeenCalledOnce());
	expect(api.POST).toHaveBeenCalledExactlyOnceWith("/api/v1/dictation", {
		body: { action: "select", model: model.id },
	});
});
it("keeps failures retryable and does not remember an unsuccessful choice", async () => {
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	api.POST.mockResolvedValue({ error: { message: "Download failed" } });
	await userEvent.click(await screen.findByRole("button", { name: "Use Phonon 2.5" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("Download failed");
	expect(screen.getByRole("button", { name: "Use Phonon 2.5" })).toBeEnabled();
	expect(localStorage.getItem(dictationUpgradeKey)).toBeNull();
	expect(start).not.toHaveBeenCalled();
});
it("reopens setup when a previously chosen model is no longer installed", async () => {
	localStorage.setItem(dictationUpgradeKey, "seen");
	api.GET.mockResolvedValue({ data: { ...initial, selected: model.id, models: [model] } });
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	expect(await screen.findByRole("dialog")).toBeInTheDocument();
	expect(start).not.toHaveBeenCalled();
});
it("ignores delayed responses after moving to a different chat", async () => {
	let resolve!: (value: { data: typeof initial }) => void;
	api.GET.mockImplementation(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	const view = render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	view.rerender(<Harness scope="chat-b" />);
	resolve({ data: initial });
	await waitFor(() => expect(api.GET).toHaveBeenCalledOnce());
	expect(start).not.toHaveBeenCalled();
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("does not select or start in another chat after a delayed install response", async () => {
	let resolve!: (value: { data: typeof installed }) => void;
	api.POST.mockImplementation(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	const view = render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await userEvent.click(await screen.findByRole("button", { name: "Use Phonon 2.5" }));
	view.rerender(<Harness scope="chat-b" />);
	resolve({ data: installed });
	await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	expect(api.POST).toHaveBeenCalledTimes(1);
	expect(start).not.toHaveBeenCalled();
	expect(localStorage.getItem(dictationUpgradeKey)).toBeNull();
});

it("closes the chooser when a download starts, so nothing waits on it, and says it is downloading", async () => {
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	const busy = { ...initial, installing: model.id, progressDone: 78, progressTotal: 156 };
	api.POST.mockResolvedValue({ data: busy });
	api.GET.mockResolvedValue({ data: busy });
	await userEvent.click(await screen.findByRole("button", { name: "Use Phonon 2.5" }));
	await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	expect(api.toast).toHaveBeenCalledWith(
		"Downloading Phonon 2.5. Dictation is ready when it finishes.",
		undefined,
		expect.objectContaining({ tone: "info" }),
	);
	expect(start).not.toHaveBeenCalled();
});
it("selects the model when the background download finishes, says so, and does not start dictating", async () => {
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	const busy = { ...initial, installing: model.id, progressDone: 78, progressTotal: 156 };
	api.POST.mockResolvedValue({ data: busy });
	api.GET.mockResolvedValue({ data: busy });
	await userEvent.click(await screen.findByRole("button", { name: "Use Phonon 2.5" }));
	await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	api.GET.mockResolvedValue({ data: installed });
	api.POST.mockResolvedValue({ data: { ...installed, selected: model.id } });
	await waitFor(
		() =>
			expect(api.POST).toHaveBeenLastCalledWith("/api/v1/dictation", {
				body: { action: "select", model: model.id },
			}),
		{ timeout: 3000 },
	);
	await waitFor(() =>
		expect(api.toast).toHaveBeenCalledWith(
			"Dictation is ready",
			undefined,
			expect.objectContaining({ tone: "success" }),
		),
	);
	expect(start).not.toHaveBeenCalled();
	expect(localStorage.getItem(dictationUpgradeKey)).toBe("seen");
});
it("reports a failed background download in a toast", async () => {
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	api.POST.mockResolvedValue({ data: { ...initial, installing: model.id } });
	await userEvent.click(await screen.findByRole("button", { name: "Use Phonon 2.5" }));
	await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	api.GET.mockResolvedValue({ data: { ...initial, error: "Disk is full" } });
	await waitFor(
		() =>
			expect(api.toast).toHaveBeenCalledWith(
				"Could not update dictation.",
				"Disk is full",
				expect.objectContaining({ tone: "error" }),
			),
		{ timeout: 3000 },
	);
	expect(localStorage.getItem(dictationUpgradeKey)).toBeNull();
});
it("does not open the chooser or start dictating while a download is running", async () => {
	localStorage.setItem(dictationUpgradeKey, "seen");
	api.GET.mockResolvedValue({ data: { ...installed, installing: model.id, selected: model.id } });
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	expect(start).not.toHaveBeenCalled();
});

const catalog = [
	{ ...model, languages: ["en", "de"] },
	{ ...model, id: "phonon-2.5-en", languages: ["en"] },
	{ ...model, id: "handy-computer/parakeet-unified-en-0.6b-gguf", languages: ["en"] },
	{ ...model, id: "handy-computer/parakeet-tdt-0.6b-v3-gguf", languages: ["en", "de"] },
	{ ...model, id: "handy-computer/whisper-small-gguf", languages: ["en", "de", "hi"] },
];
it("offers Phonon, Whisper and the best overall model, and nothing else from the catalog", async () => {
	api.GET.mockResolvedValue({ data: { ...initial, selected: "", models: catalog } });
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	await screen.findByRole("dialog");
	const offered = screen.getAllByRole("button", { name: /^Use / });
	expect(offered.map((row) => row.getAttribute("aria-label"))).toEqual([
		"Use Phonon 2.5 English",
		"Use Whisper Small",
		"Use Parakeet TDT 0.6B v3",
	]);
	expect(offered[0]).toHaveTextContent("Recommended");
	expect(offered[1]).toHaveTextContent("Most languages");
	expect(offered[2]).toHaveTextContent("Best overall");
});

it("offers the multilingual Phonon when the daemon's language replaces a cached English one", async () => {
	setDictationLanguage("en");
	try {
		api.GET.mockResolvedValue({ data: { ...initial, selected: "", language: "de", languageConfigured: true, models: catalog } });
		render(<Harness />);
		await userEvent.click(screen.getByText("Dictate"));
		expect(await screen.findByRole("button", { name: "Use Phonon 2.5" })).toHaveAttribute("aria-current", "true");
		expect(screen.queryByRole("button", { name: "Use Phonon 2.5 English" })).not.toBeInTheDocument();
	} finally {
		setDictationLanguage(null);
	}
});

it("recommends Whisper for a language the other picks do not speak", async () => {
	setDictationLanguage("hi");
	try {
		api.GET.mockResolvedValue({ data: { ...initial, selected: "", models: catalog } });
		render(<Harness />);
		await userEvent.click(screen.getByText("Dictate"));
		const whisper = await screen.findByRole("button", { name: "Use Whisper Small" });
		expect(whisper).toHaveAttribute("aria-current", "true");
		expect(whisper).toHaveTextContent("Recommended");
	} finally {
		setDictationLanguage(null);
	}
});

it("offers the lightweight TinyASR pack in the first-use chooser", async () => {
	const lightweight = { id: "tinyasr/en-ru-uk", installed: false, available: true, downloadBytes: 33400935 };
	api.GET.mockResolvedValue({ data: { ...initial, models: [native, model, lightweight] } });
	render(<Harness />);
	await userEvent.click(screen.getByText("Dictate"));
	expect(await screen.findByRole("button", { name: "Use TinyASR" })).toBeEnabled();
	expect(screen.getByRole("dialog")).toHaveTextContent("TinyASR");
	expect(screen.getByRole("dialog")).toHaveTextContent("Lightweight");
	expect(screen.getByRole("dialog")).toHaveTextContent("33 MB");
});
