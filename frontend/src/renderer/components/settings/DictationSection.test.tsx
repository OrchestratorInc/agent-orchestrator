import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetDictationInstall } from "../../lib/dictation-install";
import { DictationSection } from "./DictationSection";

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock("../../lib/api-client", () => ({ apiClient: api }));
const client = vi.hoisted(() => ({ start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) }));
vi.mock("../../lib/dictation-client", () => ({
	nativeDictationAvailable: () => true,
	dictationClient: {
		onEvent: () => () => {},
		cancel: async () => {},
		authorize: async () => ({ granted: true }),
		start: client.start,
		stop: client.stop,
	},
}));
const preflight = vi.hoisted(() => ({
	input: vi.fn(async (): Promise<{ ok: boolean; message?: string }> => ({ ok: true })),
	mic: vi.fn(async (): Promise<{ ok: boolean; message?: string }> => ({ ok: true })),
}));
vi.mock("../../lib/dictation-preflight", () => ({
	checkDictationInput: preflight.input,
	probeMicrophone: preflight.mic,
}));
const initial = {
	selected: "native-macos",
	installing: "",
	stage: "",
	error: "",
	recording: false,
	models: [
		{ id: "native-macos", name: "macOS · on-device", installed: true, available: true, downloadBytes: 0 },
		{ id: "phonon-2.5", name: "Phonon 2.5", installed: false, available: true, downloadBytes: 156181652 },
	],
};
beforeEach(() => {
	vi.clearAllMocks();
	resetDictationInstall();
	api.GET.mockResolvedValue({ data: initial });
});
afterEach(() => {
	cleanup();
	resetDictationInstall();
});
async function show() {
	const view = render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<DictationSection />
		</QueryClientProvider>,
	);
	await userEvent.click(screen.getByRole("button", { name: "Advanced: models" }));
	return view;
}
it("downloads a model and shows cancellable installation progress", async () => {
	api.POST.mockResolvedValue({ data: { ...initial, installing: "phonon-2.5", stage: "Downloading and verifying" } });
	await show();
	await userEvent.click(await screen.findByRole("button", { name: "Download" }));
	expect(api.POST).toHaveBeenCalledWith("/api/v1/dictation", { body: { action: "install", model: "phonon-2.5" } });
	expect(await screen.findByRole("status")).toHaveTextContent("Downloading and verifying");
	await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(api.POST).toHaveBeenLastCalledWith("/api/v1/dictation", { body: { action: "cancel" } });
});
it("switches to an installed model and prevents deleting the selected model", async () => {
	const installed = { ...initial, models: initial.models.map((model) => ({ ...model, installed: true })) };
	api.GET.mockResolvedValue({ data: installed });
	api.POST.mockResolvedValue({ data: { ...installed, selected: "phonon-2.5" } });
	await show();
	await userEvent.click(await screen.findByRole("button", { name: "Use model" }));
	expect(api.POST).toHaveBeenCalledWith("/api/v1/dictation", { body: { action: "select", model: "phonon-2.5" } });
	await waitFor(() => expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled());
});
it("deletes an unselected downloaded model", async () => {
	api.GET.mockResolvedValue({
		data: { ...initial, models: initial.models.map((model) => ({ ...model, installed: true })) },
	});
	api.POST.mockResolvedValue({ data: initial });
	await show();
	await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
	expect(api.POST).toHaveBeenCalledWith("/api/v1/dictation", { body: { action: "delete", model: "phonon-2.5" } });
	expect(await screen.findByRole("button", { name: "Download" })).toBeEnabled();
});
it("shows failed installs and allows retry", async () => {
	api.GET.mockResolvedValue({ data: { ...initial, error: "Download failed checksum verification" } });
	await show();
	expect(await screen.findByRole("alert")).toHaveTextContent("checksum verification");
	expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
});

it("filters the expanded catalog by model name and language", async () => {
	api.GET.mockResolvedValue({
		data: {
			...initial,
			models: [
				...initial.models,
				{
					id: "handy-computer/whisper-tiny.en-gguf",
					name: "Whisper Tiny English",
					description: "English",
					languages: ["en"],
					installed: false,
					available: true,
					downloadBytes: 45904544,
				},
				{
					id: "handy-computer/parakeet-tdt-0.6b-v3-gguf",
					name: "Parakeet v3",
					languages: ["de", "fr"],
					installed: false,
					available: true,
					downloadBytes: 600000000,
				},
			],
		},
	});
	await show();
	await screen.findByText("Whisper Tiny English");
	const search = screen.getByRole("textbox", { name: "Search models or languages" });
	await userEvent.type(search, "whisper");
	expect(screen.getByText("Whisper Tiny English")).toBeInTheDocument();
	expect(screen.queryByText("Parakeet v3")).not.toBeInTheDocument();
	await userEvent.clear(search);
	await userEvent.type(search, "fr");
	expect(screen.getByText("Parakeet v3")).toBeInTheDocument();
	expect(screen.queryByText("Whisper Tiny English")).not.toBeInTheDocument();
});

it("says when the selected engine cannot be forced to a language", async () => {
	api.GET.mockResolvedValue({
		data: {
			...initial,
			selected: "phonon-2.5",
			models: initial.models.map((model) => (model.id === "phonon-2.5" ? { ...model, languageControl: false } : model)),
		},
	});
	await show();
	expect(await screen.findByText(/recognizes its languages automatically/)).toBeInTheDocument();
});

it("explains a platform limit and unloads the loaded model", async () => {
	api.GET.mockResolvedValue({ data: { ...initial, platformReason: "Needs glibc 2.28 or later", loaded: true } });
	api.POST.mockResolvedValue({ data: { ...initial, platformReason: "Needs glibc 2.28 or later", loaded: false } });
	await show();
	expect(await screen.findByRole("alert")).toHaveTextContent("Needs glibc 2.28 or later");
	await userEvent.click(screen.getByRole("button", { name: "Unload model" }));
	expect(api.POST).toHaveBeenCalledWith("/api/v1/dictation", { body: { action: "unload", model: "" } });
});

it("shows why the microphone test cannot start instead of recording", async () => {
	const installed = {
		...initial,
		selected: "phonon-2.5",
		models: initial.models.map((model) => ({ ...model, installed: true })),
	};
	api.GET.mockResolvedValue({ data: installed });
	preflight.input.mockResolvedValueOnce({ ok: false, message: "No microphone was found. Connect one and try again." });
	await show();
	await userEvent.click(await screen.findByRole("button", { name: "Test microphone" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("No microphone was found");
	expect(client.start).not.toHaveBeenCalled();
});

it("tests the selected model directly, without reopening the first-use chooser", async () => {
	const installed = {
		...initial,
		selected: "phonon-2.5",
		models: initial.models.map((model) => ({ ...model, installed: true })),
	};
	api.GET.mockResolvedValue({ data: installed });
	await show();
	const test = await screen.findByRole("button", { name: "Test microphone" });
	await waitFor(() => expect(test).toBeEnabled());
	await userEvent.click(test);
	await waitFor(() => expect(client.start).toHaveBeenCalledOnce());
	expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("scopes language choices to the selected engine and saves through the daemon", async () => {
	const whisper = {
		...initial,
		selected: "handy-computer/whisper-small-gguf",
		language: "de",
		models: [
			{
				id: "handy-computer/whisper-small-gguf",
				name: "Whisper Small",
				installed: true,
				available: true,
				downloadBytes: 269751136,
				languageControl: true,
				languages: ["fr", "en", "de"],
			},
			{
				id: "handy-computer/parakeet-tdt-0.6b-v3-gguf",
				name: "Parakeet v3",
				installed: false,
				available: true,
				downloadBytes: 739508576,
				languageControl: true,
				languages: ["it"],
			},
		],
	};
	api.GET.mockResolvedValue({ data: whisper });
	api.POST.mockResolvedValue({ data: { ...whisper, language: "fr" } });
	await show();
	await screen.findByText("Phone recognizer");
	await userEvent.click(screen.getByRole("combobox", { name: "Language" }));
	const options = await screen.findAllByRole("option");
	expect(options.map((el) => el.textContent)).toEqual(["Same as the app", "English", "French", "German"]);
	await userEvent.click(screen.getByRole("option", { name: "French" }));
	expect(api.POST).toHaveBeenCalledWith("/api/v1/dictation", { body: { action: "language", language: "fr" } });
});

it("links TinyASR models to their Hugging Face repo with the license", async () => {
	api.GET.mockResolvedValue({
		data: {
			...initial,
			models: [
				...initial.models,
				{
					id: "tinyasr/en-ru-uk",
					name: "TinyASR · English, Russian, Ukrainian",
					languages: ["en", "ru", "uk"],
					installed: false,
					available: true,
					downloadBytes: 33400935,
					license: "GPL-3.0",
				},
			],
		},
	});
	show();
	const link = await screen.findByRole("link", { name: "TinyASR · English, Russian, Ukrainian" });
	expect(link).toHaveAttribute("href", "https://huggingface.co/TelegramMessenger/TinyASR");
	expect(link).toHaveAttribute("title", "GPL-3.0");
});


it("shows where to install the separate TinyASR runner when it is missing", async () => {
	const runnerPath = "/Users/me/Library/Application Support/Orchestrator/dictation/tinyasr/ao-tinyasr";
	api.GET.mockResolvedValue({
		data: {
			...initial,
			tinyasrRunnerInstalled: false,
			tinyasrRunnerPath: runnerPath,
			models: [
				...initial.models,
				{
					id: "tinyasr/en-ru-uk",
					name: "TinyASR · English, Russian, Ukrainian",
					languages: ["en", "ru", "uk"],
					installed: false,
					available: true,
					downloadBytes: 33400935,
					license: "GPL-3.0",
				},
			],
		},
	});
	await show();
	const hint = await screen.findByRole("note");
	expect(hint).toHaveTextContent("ao-tinyasr");
	expect(hint).toHaveTextContent(runnerPath);
	expect(hint).toHaveTextContent("AO_TINYASR_BIN");
});
