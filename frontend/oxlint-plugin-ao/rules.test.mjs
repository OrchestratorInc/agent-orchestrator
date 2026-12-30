// @vitest-environment node
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseClass } from "./classes.mjs";
import { motionTokenMessage } from "./rules/motion-tokens.mjs";
import { gradientMessage } from "./rules/no-decorative-gradient.mjs";
import { hoverMotionMessage } from "./rules/no-hover-motion.mjs";
import { chipAlignOverrideMessage, inlineBaselineAlignMessage } from "./rules/no-misaligned-inline-chip.mjs";
import { declares, packageOf } from "./rules/no-undeclared-package.mjs";
import { findUnscopedHasVariants } from "./rules/no-unscoped-has.mjs";
import { uppercaseMessage } from "./rules/no-uppercase-labels.mjs";
import { checkRowActionClasses, NAV_ROW_BUTTON_MESSAGE, SIDEBAR_ICON_ACTION_MESSAGE } from "./rules/require-concentric-row-action.mjs";
import { suppressionMessage } from "./rules/require-suppression-reason.mjs";

const check = (rule, token) => rule({ token, ...parseClass(token) });

describe("parseClass", () => {
	it("splits variants from the utility, ignoring colons inside brackets", () => {
		expect(parseClass("group-hover/row:[&:has(>a)]:scale-y-100")).toEqual({
			variants: ["group-hover/row", "[&:has(>a)]"],
			utility: "scale-y-100",
		});
		expect(parseClass("!px-2").utility).toBe("px-2");
	});
});

describe("ao/no-hover-motion", () => {
	it.each(["hover:scale-105", "active:scale-95", "group-hover:-translate-y-0.5", "group-hover/card:translate-x-1"])("reports %s", (token) => {
		expect(check(hoverMotionMessage, token)).toMatch(/moves or scales/);
	});
	it.each(["scale-95", "hover:bg-raised", "focus-visible:scale-105", "data-[state=open]:scale-100"])("leaves %s alone", (token) => {
		expect(check(hoverMotionMessage, token)).toBeNull();
	});
});

describe("ao/no-decorative-gradient", () => {
	it.each(["bg-linear-to-b", "bg-gradient-to-r", "bg-radial", "bg-conic-180", "bg-[linear-gradient(to_bottom,red,blue)]", "hover:bg-[repeating-linear-gradient(45deg,red,blue)]"])("reports %s", (token) => {
		expect(check(gradientMessage, token)).toMatch(/gradient/);
	});
	it.each(["bg-raised", "bg-(--color-bg-secondary)", "mask-linear-to-b"])("leaves %s alone", (token) => {
		expect(check(gradientMessage, token)).toBeNull();
	});
});

describe("ao/motion-tokens", () => {
	it("names the same-value step for a literal duration on the scale", () => {
		expect(check(motionTokenMessage, "duration-150")).toMatch(/duration-normal \(the same 150ms/);
		expect(check(motionTokenMessage, "duration-200")).toMatch(/duration-moderate/);
	});
	it.each(["duration-300", "duration-[180ms]", "ease-[cubic-bezier(0.2,0,0,1)]", "ease-in"])("reports %s", (token) => {
		expect(check(motionTokenMessage, token)).not.toBeNull();
	});
	it.each(["duration-0", "duration-fast", "duration-panel", "ease-out", "ease-in-out", "ease-linear"])("leaves %s alone", (token) => {
		expect(check(motionTokenMessage, token)).toBeNull();
	});
});

describe("ao/no-uppercase-labels", () => {
	it("reports ALL CAPS", () => {
		expect(check(uppercaseMessage, "uppercase")).toMatch(/ALL CAPS/);
		expect(check(uppercaseMessage, "md:uppercase")).toMatch(/ALL CAPS/);
	});
	it.each(["normal-case", "tracking-wide", "capitalize"])("leaves %s alone", (token) => {
		expect(check(uppercaseMessage, token)).toBeNull();
	});
});

describe("ao/no-unscoped-has", () => {
	it.each(["[body:has([data-dialog-open])_&]:overflow-hidden", "[*:not(.safe):has([data-open])_&]:hidden", "in-[:has(x)]:p-2"])("reports %s", (token) => {
		expect(findUnscopedHasVariants(token)).toHaveLength(1);
	});
	it.each(["[&:has([data-slot=icon])]:ps-2", "[&:not(:has(+[data-slot=footer]))]:rounded-b-2xl", "[:has(>input)]:p-2"])("leaves %s alone", (token) => {
		expect(findUnscopedHasVariants(token)).toEqual([]);
	});
});

describe("ao/no-misaligned-inline-chip", () => {
	it.each([
		"inline-flex h-5 items-baseline align-middle leading-5",
		"inline-flex items-baseline hover:align-middle",
	])("reports align-middle paired with items-baseline (%s)", (classes) => {
		expect(inlineBaselineAlignMessage(classes)).toMatch(/vertical-align: baseline/);
	});
	it.each([
		"inline-flex h-5 items-baseline leading-5",
		"inline-flex items-center align-middle",
		"inline-flex items-baseline align-bottom",
		"inline-flex items-baseline [&_svg]:align-middle",
		"inline-flex items-baseline [&:hover_svg]:align-middle",
		"inline-flex items-baseline *:align-middle",
	])("leaves %s alone", (classes) => {
		expect(inlineBaselineAlignMessage(classes)).toBeNull();
	});
	it.each(["align-middle select-none", "mx-0.5 align-top", "align-[0.1em]", "align-(--chip-align)", "hover:align-middle", "[.compact_&]:align-middle"])("reports chip align override %s", (classes) => {
		expect(chipAlignOverrideMessage(classes)).toMatch(/vertical-align: baseline/);
	});
	it.each(["mx-0.5 select-none", "align-baseline select-none", "[&_svg]:align-middle"])("leaves chip class %s alone", (classes) => {
		expect(chipAlignOverrideMessage(classes)).toBeNull();
	});
});

describe("ao/require-concentric-row-action", () => {
	it.each([
		{ size: "icon-xs", alwaysTokens: [] },
		{ size: "icon-xs", alwaysTokens: ["shrink-0"] },
		{ size: "icon-xs", alwaysTokens: ["hover:sidebar-icon-action"] },
		{ size: ["icon-xs", "sm"], alwaysTokens: [] },
		{ size: "none", alwaysTokens: ["size-5"] },
		{ size: "none", alwaysTokens: ["size-6!"] },
		{ size: "none", alwaysTokens: ["size-control-sm"] },
	])("reports compact sidebar button without sidebar-icon-action (%j)", ({ size, alwaysTokens }) => {
		expect(checkRowActionClasses({ alwaysTokens, isSidebar: true, size })).toBe(SIDEBAR_ICON_ACTION_MESSAGE);
	});
	it.each([
		{ size: "icon-xs", alwaysTokens: ["sidebar-icon-action", "[&_svg]:size-icon-sm"] },
		{ size: "none", alwaysTokens: ["size-5", "sidebar-icon-action"] },
		{ size: "icon-sm", alwaysTokens: ["relative"] },
		{ size: "none", alwaysTokens: ["size-control-board", "rounded-lg"] },
		{ size: "none", alwaysTokens: ["size-7.5"] },
	])("leaves valid sidebar button alone (%j)", ({ size, alwaysTokens }) => {
		expect(checkRowActionClasses({ alwaysTokens, isSidebar: true, size })).toBeNull();
	});
	it.each([
		{ alwaysTokens: [], size: "icon-xs" },
		{ alwaysTokens: ["rounded-lg"], size: "sm" },
		{ alwaysTokens: ["sidebar-icon-action"], size: "icon-xs" },
		{ alwaysTokens: ["rounded-[calc(var(--radius-lg)+4px)]"], size: "icon-xs" },
		{ alwaysTokens: ["rounded-[calc(var(--radius-control)-0px)]"], size: "icon-xs" },
		{ alwaysTokens: ["rounded-sm", "rounded-full"], size: "icon-xs" },
		{ alwaysTokens: ["rounded-full!", "rounded-sm"], size: "icon-xs" },
	])("reports a Button inside a non-sidebar NavRowHighlight row without a concentric radius (%j)", ({ alwaysTokens, size }) => {
		expect(checkRowActionClasses({ alwaysTokens, inNavRow: true, isSidebar: false, size })).toBe(NAV_ROW_BUTTON_MESSAGE);
	});
	it.each([
		{ alwaysTokens: ["sidebar-icon-action"], isSidebar: true },
		{ alwaysTokens: ["notification-row-clear"] },
		{ alwaysTokens: ["rounded-sm"] },
		{ alwaysTokens: ["rounded-md"] },
		{ alwaysTokens: ["rounded-(--radius-control-nested)"] },
		{ alwaysTokens: ["rounded-[calc(var(--radius-control)-4px)]"] },
		{ alwaysTokens: ["rounded-[calc(var(--radius-lg)_-_var(--space-1))]"] },
		{ alwaysTokens: ["rounded-full", "rounded-sm"] },
		{ alwaysTokens: ["rounded-sm!", "rounded-full"] },
		{ alwaysTokens: [], variant: "link" },
		{ alwaysTokens: [], shape: "pill" },
	])("accepts concentric or exempt NavRowHighlight Button (%j)", (options) => {
		expect(checkRowActionClasses({ inNavRow: true, size: "icon-xs", ...options })).toBeNull();
	});
});

describe("ao/require-suppression-reason", () => {
	it.each([" oxlint-disable-next-line shadcn/no-restyle", " oxlint-disable ao/no-raw-button --  ", " @ts-expect-error", " @ts-ignore: ", " eslint-disable-next-line ao/no-raw-button", " eslint-disable", " eslint-disable-next-line eslint/no-restricted-imports", " eslint-disable-line react-hooks/exhaustive-deps, shadcn/no-restyle"])("reports %j", (comment) => {
		expect(suppressionMessage(comment)).not.toBeNull();
	});
	it.each([
		" oxlint-disable-next-line shadcn/no-restyle -- the grip's hover line",
		" @ts-expect-error the DOM lib lacks this event",
		" eslint-disable-next-line react-hooks/exhaustive-deps",
		" an ordinary comment",
	])("accepts %j", (comment) => {
		expect(suppressionMessage(comment)).toBeNull();
	});
});

describe("ao/no-undeclared-package", () => {
	it.each([
		["react", "react"],
		["react-dom/server", "react-dom"],
		["@scope/name/deep.js", "@scope/name"],
		["./local", null],
		["@/components/ui/button", null],
		["fs/promises", null],
		["node:fs", null],
		["virtual:thing", null],
	])("reads the package of %j", (source, name) => {
		expect(packageOf(source)).toBe(name);
	});
	it("accepts a listed package and the package itself, and its types only for a type-only import", () => {
		const manifest = { name: "@ao/app", dependencies: { react: "1" }, devDependencies: { "@types/hast": "1", "@types/scope__name": "1" } };
		const missing = (typeOnly) => ["react", "hast", "@scope/name", "@ao/app", "mdast", "constructor"].filter((name) => !declares(manifest, name, typeOnly));
		expect(missing(true)).toEqual(["mdast", "constructor"]);
		expect(missing(false)).toEqual(["hast", "@scope/name", "mdast", "constructor"]);
	});
});

// The rules only count if Oxlint loads the plugin and runs them on real source.
describe("the plugin under Oxlint", () => {
	const frontend = resolve(import.meta.dirname, "..");
	const dir = mkdtempSync(join(tmpdir(), "oxlint-plugin-ao-"));
	afterAll(() => rmSync(dir, { force: true, recursive: true }));

	beforeAll(() => {
		writeFileSync(
			join(dir, ".oxlintrc.json"),
			JSON.stringify({
				jsPlugins: [resolve(import.meta.dirname, "index.mjs")],
				categories: { correctness: "off" },
				rules: {
					"ao/no-hover-motion": "error",
					"ao/no-misaligned-inline-chip": "error",
					"ao/no-decorative-gradient": "error",
					"ao/no-ellipsis-copy": "error",
					"ao/motion-tokens": "error",
					"ao/no-uppercase-labels": "error",
					"ao/no-raw-button": "error",
					"ao/no-undeclared-package": "error",
					"ao/no-unscoped-has": "error",
					"ao/require-concentric-row-action": "error",
					"ao/require-suppression-reason": "error",
				},
			}),
		);
	});

	it("reports each rule on a fixture and honours a reasoned disable", () => {
		writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { "@types/ws": "1" } }));
		writeFileSync(
			join(dir, "fixture.tsx"),
			[
				'import type { Data } from "ws";',
				'import { type RawData } from "ws";',
				'export type { WebSocket } from "ws";',
				'type Options = import("ws").ClientOptions;',
				'import { WebSocketServer } from "ws";',
				'export { createWebSocketStream } from "ws";',
				'const load = () => [import("ws"), require("ws")];',
				'import legacy = require("ws");',
				'import type legacyTypes = require("ws");',
				"const ROW_ACTION_CLASS = \"sidebar-icon-action [&_svg]:size-icon-sm\";",
				"export function Fixture() {",
				"\treturn (",
				'\t\t<div className="hover:scale-105 bg-linear-to-b duration-150 uppercase [body:has([data-open])_&]:hidden">',
				'\t\t\t<div className={NAV_ROW_HIGHLIGHT_HOST_CLASS}><NavRowHighlight /><Button size="icon-xs" variant="quiet" /><Button className="rounded-sm" size="icon-xs" variant="quiet" /></div>',
				'\t\t\t<Button data-telemetry-id="sidebar.folder_menu" size="icon-xs" variant="quiet" />',
				'\t\t\t<Button className={ROW_ACTION_CLASS} data-telemetry-id="sidebar.folder_menu" size="icon-xs" variant="quiet" />',
				'\t\t\t<span className="inline-flex h-5 items-baseline align-middle leading-5" />',
				'\t\t\t<span className={`inline-flex items-baseline ${cond ? "align-middle" : ""}`} />',
				'\t\t\t<span className={cn(["items-baseline", "align-middle"])} />',
				'\t\t\t{["items-baseline", "align-middle"].map((c) => <span key={c} className={c} />)}',
				'\t\t\t<span className={cn(cond ? "items-baseline" : "items-center align-middle")} />',
				'\t\t\t<span className={cn(cond ? "items-baseline" : "items-center", !cond && "align-middle")} />',
				'\t\t\t<MentionChip className="align-middle select-none" />',
				'\t\t\t<MentionChip className={`align-middle${active ? " font-medium" : ""}`} />',
				'\t\t\t<MentionChip className={`[&_${tag}]:align-middle`} />',
				'\t\t\t<a className={cn([PULL_REQUEST_CHIP_CLASS, "mx-0.5 align-middle"])} />',
				'\t\t\t<p title={busy ? "Saving…" : "Save"} className="[&>p]:after:content-[\'...\']">Loading...</p>',
				"\t\t\t{/* oxlint-disable-next-line ao/no-ellipsis-copy -- fixture: a cut-off excerpt */}",
				'\t\t\t<pre>{excerpt + "…"}</pre>',
				"\t\t\t<button type=\"button\">x</button>",
				"\t\t\t{/* oxlint-disable-next-line ao/no-raw-button -- fixture: a reasoned disable is honoured */}",
				"\t\t\t<button type=\"button\">y</button>",
				"\t\t\t{/* oxlint-disable-next-line ao/no-raw-button */}",
				"\t\t\t<button type=\"button\">z</button>",
				"\t\t\t{/* eslint-disable-next-line ao/no-raw-button */}",
				"\t\t\t<button type=\"button\">w</button>",
				"\t\t</div>",
				"\t);",
				"}",
				"",
			].join("\n"),
		);
		const run = spawnSync(process.execPath, [join(frontend, "node_modules/oxlint/bin/oxlint"), "--format=json", "fixture.tsx"], { cwd: dir, encoding: "utf8" });
		const codes = JSON.parse(run.stdout).diagnostics.map((diagnostic) => diagnostic.code).sort();
		expect(codes).toEqual([
			"ao(motion-tokens)",
			"ao(no-decorative-gradient)",
			"ao(no-ellipsis-copy)",
			"ao(no-ellipsis-copy)",
			"ao(no-hover-motion)",
			"ao(no-misaligned-inline-chip)",
			"ao(no-misaligned-inline-chip)",
			"ao(no-misaligned-inline-chip)",
			"ao(no-misaligned-inline-chip)",
			"ao(no-misaligned-inline-chip)",
			"ao(no-misaligned-inline-chip)",
			"ao(no-raw-button)",
			"ao(no-undeclared-package)",
			"ao(no-undeclared-package)",
			"ao(no-undeclared-package)",
			"ao(no-undeclared-package)",
			"ao(no-undeclared-package)",
			"ao(no-undeclared-package)",
			"ao(no-unscoped-has)",
			"ao(no-uppercase-labels)",
			"ao(require-concentric-row-action)",
			"ao(require-concentric-row-action)",
			"ao(require-suppression-reason)",
			"ao(require-suppression-reason)",
		]);
	});

	it("checks ao/require-concentric-row-action per isolated case", () => {
		const cases = [
			["cn-nested-then-full.tsx", 1, 'export const C = () => <div><NavRowHighlight /><Button className={cn("rounded-sm", "rounded-full")} size="icon-xs" variant="quiet" /></div>;'],
			["cn-full-then-nested.tsx", 0, 'export const C = () => <div><NavRowHighlight /><Button className={cn("rounded-full", "rounded-sm")} size="icon-xs" variant="quiet" /></div>;'],
			["cn-important-nested-then-full.tsx", 0, 'export const C = () => <div><NavRowHighlight /><Button className={cn("rounded-sm!", "rounded-full")} size="icon-xs" variant="quiet" /></div>;'],
			["cn-important-full-then-nested.tsx", 1, 'export const C = () => <div><NavRowHighlight /><Button className={cn("rounded-full!", "rounded-sm")} size="icon-xs" variant="quiet" /></div>;'],
			["str-important-nested-then-full.tsx", 0, 'export const C = () => <div><NavRowHighlight /><Button className="rounded-sm! rounded-full" size="icon-xs" variant="quiet" /></div>;'],
			["str-important-full-then-nested.tsx", 1, 'export const C = () => <div><NavRowHighlight /><Button className="rounded-full! rounded-sm" size="icon-xs" variant="quiet" /></div>;'],
			["non-sidebar-action-class.tsx", 1, 'export const C = () => <div><NavRowHighlight /><Button className="sidebar-icon-action" size="icon-xs" variant="quiet" /></div>;'],
			["fragment-nav-row.tsx", 1, 'export const C = () => <div><><NavRowHighlight /></><Button size="icon-xs" variant="quiet" /></div>;'],
			["calc-plus.tsx", 1, 'export const C = () => <div><NavRowHighlight /><Button className="rounded-[calc(var(--radius-lg)+4px)]" size="icon-xs" variant="quiet" /></div>;'],
			["cond-size-only.tsx", 1, 'export const C = ({ cond }) => <Button data-telemetry-id="sidebar.a" size={cond ? "icon-xs" : "sm"} variant="quiet" />;'],
			["cond-size-link-correlated-ok.tsx", 0, 'export const C = ({ cond }) => <Button data-telemetry-id="sidebar.a" size={cond ? "icon-xs" : "icon-sm"} variant={cond ? "link" : "quiet"} />;'],
			["cond-size-link-correlated-bad.tsx", 1, 'export const C = ({ cond }) => <Button data-telemetry-id="sidebar.a" size={cond ? "icon-xs" : "icon-sm"} variant={cond ? "quiet" : "link"} />;'],
			["concat-ok.tsx", 0, 'export const C = () => <Button className={"sidebar-icon-" + "action"} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["concat-bad.tsx", 1, 'export const C = () => <Button className={"sidebar-icon-action" + "-invalid"} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["concat-cond-boundary-ok.tsx", 0, 'export const C = ({ cond }) => <Button className={"sidebar-icon-action" + (cond ? " text-foreground" : "")} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["tpl-cond-boundary-ok.tsx", 0, 'export const C = ({ cond }) => <Button className={`sidebar-icon-action${cond ? " text-foreground" : ""}`} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["tpl-bad.tsx", 1, 'export const C = () => <Button className={`${"sidebar-icon-action"}-invalid`} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["tpl-cn-suffix-bad.tsx", 1, 'export const C = () => <Button className={`${cn("sidebar-icon-action")}-invalid`} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["tpl-cn-inner-ok.tsx", 0, 'export const C = () => <Button className={`${cn("sidebar-icon-action", "text-foreground")}-invalid`} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["obj-true-ok.tsx", 0, 'export const C = () => <Button className={cn({ "sidebar-icon-action": true })} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["obj-false-bad.tsx", 1, 'export const C = () => <Button className={cn({ "sidebar-icon-action": false })} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["cond-class-bad.tsx", 1, 'export const C = ({ cond }) => <Button className={cond ? "sidebar-icon-action" : ""} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["cond-class-both-ok.tsx", 0, 'export const C = ({ cond }) => <Button className={cond ? "sidebar-icon-action text-foreground" : "sidebar-icon-action text-muted-foreground"} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["lexical-siblings-ok.tsx", 0, 'export function A() { const c = "sidebar-icon-action"; return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; } export function B() { const c = "sidebar-icon-action"; return <Button className={c} data-telemetry-id="sidebar.b" size="icon-xs" />; }'],
			["lexical-shadow-bad.tsx", 1, 'const C_CLS = "sidebar-icon-action"; export function A() { const C_CLS = ""; return <Button className={C_CLS} data-telemetry-id="sidebar.a" size="icon-xs" />; }'],
			["var-hoist-block-ok.tsx", 0, 'export function A() { { var c = "sidebar-icon-action"; } return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; }'],
			["var-hoist-if-bad.tsx", 1, 'export function A({ cond }) { if (cond) { var c = "sidebar-icon-action"; } return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; }'],
			["var-redecl-bare-ok.tsx", 0, 'export function A() { var c = "sidebar-icon-action"; var c; return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; }'],
			["var-redecl-same-ok.tsx", 0, 'export function A() { var c = "sidebar-icon-action"; var c = "sidebar-icon-action"; return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; }'],
			["const-in-if-ok.tsx", 0, 'export function A({ ok }) { if (ok) { const c = "sidebar-icon-action"; return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; } return null; }'],
			["notif-clear-control-ok.tsx", 0, 'export const C = () => <div><NavRowHighlight /><Button className="notification-row-clear rounded-(--radius-control)" size="icon-xs" variant="quiet" /></div>;'],
			["notif-clear-full-bad.tsx", 1, 'export const C = () => <div><NavRowHighlight /><Button className="notification-row-clear rounded-full" size="icon-xs" variant="quiet" /></div>;'],
			["cond-important-or-normal-ok.tsx", 0, 'export const C = ({ cond }) => <div><NavRowHighlight /><Button className={cond ? "rounded-sm!" : "rounded-sm"} size="icon-xs" variant="quiet" /></div>;'],
			["obj-multi-suffix-ok.tsx", 0, 'export const C = () => <Button className={`${cn({ "sidebar-icon-action": true, "text-foreground": true })}-invalid`} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["obj-unresolved-suffix-bad.tsx", 1, 'export const C = ({ cond }) => <Button className={`${cn({ "sidebar-icon-action": true, [cond]: true })}-invalid`} data-telemetry-id="sidebar.a" size="icon-xs" variant="quiet" />;'],
			["cond-literal-ws-bad.tsx", 1, 'export const C = ({ name }) => <Button data-telemetry-id="sidebar.a" size={name === "a b" ? "icon-xs" : "icon-sm"} variant={name === "a  b" ? "link" : "quiet"} />;'],
			["cond-stateful-call-bad.tsx", 1, 'export const C = ({ next }) => <Button data-telemetry-id="sidebar.a" size={next() ? "icon-xs" : "icon-sm"} variant={next() ? "link" : "quiet"} />;'],
			["let-reassigned-bad.tsx", 1, 'export function A({ ok }) { if (ok) { let c = "sidebar-icon-action"; c = ""; return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; } return null; }'],
			["var-reassigned-redecl-bad.tsx", 1, 'export function A() { var c = "sidebar-icon-action"; c = ""; var c; return <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; }'],
			["cond-full-and-important-ok.tsx", 0, 'export const C = ({ cond }) => <div><NavRowHighlight /><Button className={cond ? "rounded-full rounded-sm!" : "rounded-sm"} size="icon-xs" variant="quiet" /></div>;'],
			["id-bound-cond-size-bad.tsx", 1, 'export function A({ cond }) { const size = cond ? "icon-xs" : "icon-sm"; return <Button data-telemetry-id="sidebar.a" size={size} variant="quiet" />; }'],
			["id-bound-literal-size-bad.tsx", 1, 'export function A() { const size = "icon-xs"; return <Button data-telemetry-id="sidebar.a" size={size} variant="quiet" />; }'],
			["same-value-assign-size-bad.tsx", 1, 'export function A() { let size: "icon-xs" | "icon-sm" = "icon-xs"; size = "icon-xs"; return <Button data-telemetry-id="sidebar.a" size={size} />; }'],
			["later-write-after-jsx-ok.tsx", 0, 'export function A() { let c = "sidebar-icon-action"; const btn = <Button className={c} data-telemetry-id="sidebar.a" size="icon-xs" />; c = ""; return btn; }'],
			["cond-shadowed-id-bad.tsx", 1, 'const cond = false; const variant = cond ? "link" : "quiet"; export function A({ cond }: { cond: boolean }) { return <Button data-telemetry-id="sidebar.a" size={cond ? "icon-xs" : "icon-sm"} variant={variant} />; }'],
			["cond-member-getter-bad.tsx", 1, 'export function A({ state }) { return <Button data-telemetry-id="sidebar.a" size={state.flag ? "icon-xs" : "icon-sm"} variant={state.flag ? "link" : "quiet"} />; }'],
		];
		for (const [name, , source] of cases) writeFileSync(join(dir, name), `${source}\n`);
		const run = spawnSync(
			process.execPath,
			[join(frontend, "node_modules/oxlint/bin/oxlint"), "--format=json", ...cases.map(([name]) => name)],
			{ cwd: dir, encoding: "utf8" },
		);
		const allDiagnostics = JSON.parse(run.stdout).diagnostics;
		expect(allDiagnostics.filter((diagnostic) => diagnostic.code !== "ao(require-concentric-row-action)")).toEqual([]);
		const diagnostics = allDiagnostics.filter((diagnostic) => diagnostic.code === "ao(require-concentric-row-action)");
		const counts = new Map();
		for (const diagnostic of diagnostics) {
			const file = basename(diagnostic.filename);
			counts.set(file, (counts.get(file) ?? 0) + 1);
		}
		for (const [name, expected] of cases) {
			expect(counts.get(name) ?? 0, name).toBe(expected);
		}
	});
});
