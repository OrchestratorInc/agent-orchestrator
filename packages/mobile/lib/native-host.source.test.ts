// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("@expo/ui", () => ({ Host: "Host" }));

import { InlineHost, ScreenHost } from "./native-host";

const root = fileURLToPath(new URL("..", import.meta.url));
const wrappers = new Set(["lib/native-host.tsx", "lib/native-host.android.tsx"]);

// Full-page SwiftUI Forms and Lists, which lay their content out inside the screen's safe area.
const screenHosts = [
	"app/sheets/machines.tsx",
	"lib/MachineDetail.tsx",
	"lib/MachineEditorForm.tsx",
	"lib/MachineNameForm.tsx",
	"lib/ManualConnectSheet.tsx",
	"lib/NativePickerList.tsx",
	"lib/SettingsForm.tsx",
	"lib/chat/ConversationActionsPage.tsx",
	"lib/cloud/NewProjectForm.tsx",
	"lib/files/QueuedComments.tsx",
	"lib/localProject/LocalProjectForm.tsx",
	"lib/review-actions-sheet.ios.tsx",
	"lib/reviewer-choice-sheet.ios.tsx",
];

function sources(dir: string): string[] {
	return readdirSync(join(root, dir)).flatMap((name) => {
		const path = join(dir, name).split(sep).join("/");
		if (statSync(join(root, path)).isDirectory()) return name === "node_modules" ? [] : sources(path);
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
	});
}

function importsHost(source: string): boolean {
	const imports = source.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+"@expo\/ui(?:\/swift-ui)?"/g);
	return [...imports].some(([, typeOnly, names]) => !typeOnly && names
		.split(",")
		.map((name) => name.trim())
		.some((name) => !name.startsWith("type ") && name.split(/\s+as\s+/)[0] === "Host"));
}

describe("native hosts", () => {
	const files = [...sources("lib"), ...sources("app")];

	it("reach SwiftUI only through InlineHost or ScreenHost", () => {
		const offenders = files.filter((path) => !wrappers.has(path) && importsHost(readFileSync(join(root, path), "utf8")));
		expect(offenders).toEqual([]);
	});

	it("keep the safe area only for the listed full-page hosts", () => {
		const screens = files.filter((path) => !wrappers.has(path) && /<ScreenHost\b/.test(readFileSync(join(root, path), "utf8")));
		expect(screens.sort()).toEqual([...screenHosts].sort());
	});

	it("drops the safe area for an inline host and keeps it for a screen host", () => {
		expect(InlineHost({ children: null }).props.ignoreSafeArea).toBe("all");
		expect(ScreenHost({ children: null }).props.ignoreSafeArea).toBeUndefined();
	});
});
