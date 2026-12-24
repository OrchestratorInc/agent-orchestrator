// @vitest-environment node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import {
	buildSampleApiFixtures,
	sampleProjectResponse,
	sampleSessionBackgroundTasks,
	sampleWorkspaceBranches,
	sampleWorkspaceFiles,
	sampleWorkspaceHistory,
	sampleWorkspaceManifest,
} from "./web-preview-bridge.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const normalizePath = (p: string) => p.replace(/\\/g, "/");
const virtualFile = normalizePath(resolve(scriptDir, "../src/api/__web_preview_fixtures__.ts"));

function typecheckFixtures(entries: Array<[string, unknown]>): string[] {
	const lines = [
		'import type { paths } from "./schema";',
		'type GetJson<P extends keyof paths> = paths[P] extends { get: { responses: { 200: { content: { "application/json": infer T } } } } } ? T : never;',
		...entries.map(
			([path, payload], index) =>
				`export const fixture_${index}: GetJson<${JSON.stringify(path)}> = ${JSON.stringify(payload)};`,
		),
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
		const entry = entries[line - 2];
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
	];

	expect(typecheckFixtures(entries)).toEqual([]);
});
