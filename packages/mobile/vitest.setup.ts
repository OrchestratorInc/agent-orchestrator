import { vi } from "vitest";

vi.mock("expo-speech-recognition", () => ({
	ExpoSpeechRecognitionModule: {
		getSupportedLocales: async () => ({ locales: [], installedLocales: [] }),
	},
}));

// expo-symbols cannot load under node: its entry reaches expo-modules-core
// through expo-font. `AppSymbol` is meant to sit in widely shared chrome, so it
// is mocked once here rather than in every test that happens to render one.
// The host element keeps every prop, so a test can still read which symbol,
// tint and accessibility a glyph was given.
vi.mock("expo-symbols", () => ({
	SymbolView: "SymbolView",
	unstable_getMaterialSymbolSourceAsync: async () => null,
}));

// expo-device cannot load under node either. The connect path names this
// phone when it pairs, so the module is reached from most connection tests.
vi.mock("expo-device", () => ({ deviceName: "Test phone", osName: "iOS", totalMemory: null }));

// expo-keep-awake reaches expo-modules-core too. Dictation holds it while the
// mic is open, so every composer that carries a mic key loads it.
vi.mock("expo-keep-awake", () => ({
	activateKeepAwakeAsync: vi.fn(async () => {}),
	deactivateKeepAwake: vi.fn(async () => {}),
}));

// expo-image reaches expo-modules-core native view managers, which do not load under Node.
vi.mock("expo-image", () => ({
	Image: "Image",
}));

// expo-image-manipulator reaches expo-modules-core too. Every composer that picks photos loads it.
vi.mock("expo-image-manipulator", () => ({
	ImageManipulator: { manipulate: vi.fn() },
	SaveFormat: { JPEG: "jpeg", PNG: "png", WEBP: "webp" },
}));
