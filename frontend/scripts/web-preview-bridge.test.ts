// @vitest-environment node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import {
	buildSampleApiFixtures,
	sampleProjectResponse,
	sampleSessionBackgroundTasks,
	sampleV2Conversation,
	sampleV2EnsureChat,
	sampleV2ProjectRepos,
	sampleWorkspaceBranches,
	sampleWorkspaceFiles,
	sampleWorkspaceHistory,
	sampleWorkspaceManifest,
} from "./web-preview-bridge.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const normalizePath = (p: string) => p.replace(/\\/g, "/");
const virtualFile = normalizePath(resolve(scriptDir, "../src/api/__web_preview_fixtures__.ts"));

function typecheckFixtures(entries: Array<[string, unknown]>): string[] {
	const preamble = [
		'import type { paths } from "./schema";',
		'type GetJson<P extends keyof paths> = paths[P] extends { get: { responses: { 200: { content: { "application/json": infer T } } } } } ? T : never;',
		'type PostJson<P extends keyof paths> = paths[P] extends { post: { responses: { 200: { content: { "application/json": infer T } } } } } ? T : never;',
	];
	const lines = [
		...preamble,
		...entries.map(([path, payload], index) => {
			const [method, route] = path.startsWith("POST ") ? ["PostJson", path.slice(5)] : ["GetJson", path];
			return `export const fixture_${index}: ${method}<${JSON.stringify(route)}> = ${JSON.stringify(payload)};`;
		}),
	];
	const sourceText = `${lines.join("\n")}\n`;
	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		lib: ["lib.es2022.d.ts"],
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		types: [],
	};
	const baseHost = ts.createCompilerHost(options);
	const isVirtual = (fileName: string) =>
		ts.sys.useCaseSensitiveFileNames
			? normalizePath(fileName) === virtualFile
			: normalizePath(fileName).toLowerCase() === virtualFile.toLowerCase();

	const host: ts.CompilerHost = {
		...baseHost,
		fileExists: (fileName) => isVirtual(fileName) || baseHost.fileExists(fileName),
		readFile: (fileName) => (isVirtual(fileName) ? sourceText : baseHost.readFile(fileName)),
		getSourceFile: (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) =>
			isVirtual(fileName)
				? ts.createSourceFile(fileName, sourceText, languageVersionOrOptions, true)
				: baseHost.getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile),
		writeFile: () => {},
	};

	const program = ts.createProgram([virtualFile], options, host);
	return ts.getPreEmitDiagnostics(program).map((diag) => {
		const message = ts.flattenDiagnosticMessageText(diag.messageText, "\n");
		if (!diag.file || diag.start === undefined || !isVirtual(diag.file.fileName)) {
			return message;
		}
		const { line } = diag.file.getLineAndCharacterOfPosition(diag.start);
		const entry = entries[line - preamble.length];
		return entry ? `${entry[0]}: ${message}` : `line ${line + 1}: ${message}`;
	});
}

it("validates every web preview sample fixture against the generated OpenAPI schema", () => {
	const staticFixtures = buildSampleApiFixtures(new Date("2026-01-15T12:00:00.000Z"));
	const entries: Array<[string, unknown]> = [
		...Object.entries(staticFixtures),
		["/api/v1/projects/{id}", sampleProjectResponse("ao-demo")],
		["/api/v1/sessions/{sessionId}/workspace/manifest", sampleWorkspaceManifest("demo-needs-input")],
		["/api/v1/sessions/{sessionId}/workspace/files", sampleWorkspaceFiles("demo-needs-input")],
		["/api/v1/sessions/{sessionId}/workspace/history", sampleWorkspaceHistory("demo-needs-input")],
		["/api/v1/sessions/{sessionId}/workspace/branches", sampleWorkspaceBranches("demo-needs-input")],
		["/api/v1/sessions/{sessionId}/background-tasks", sampleSessionBackgroundTasks("demo-needs-input")],
		["/api/v1/settings", buildSampleApiFixtures(new Date("2026-01-15T12:00:00.000Z"), { sample: "v2" })["/api/v1/settings"]],
		["/api/v1/sessions/{sessionId}/conversation", sampleV2Conversation("web-app-orchestrator")],
		["/api/v1/sessions/{sessionId}/conversation", sampleV2Conversation("docs-site-orchestrator")],
		["/api/v1/sessions/{sessionId}/conversation", sampleV2Conversation("wa-working")],
		["/api/v1/projects/{id}/repos", sampleV2ProjectRepos("web-app")],
		["POST /api/v1/projects/{id}/orchestrator/ensure-chat", sampleV2EnsureChat("web-app")],
	];

	expect(typecheckFixtures(entries)).toEqual([]);
});
