// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	explicitWorkspaceFilePath,
	escapesCurrency,
	createWorkspaceFileLookup,
	findWorkspaceFilePath,
	isAbsoluteFileReference,
	matchWorkspaceFilePath,
	workspaceFileOpenTarget,
	normalizeWorkspaceFileReference,
	workspaceFileReferenceLine,
	createWorkspaceDirLookup,
	namedPath,
	isWindowsWorkspacePath,
	isWindowsFileSystemPlatform,
} from "./workspace-file-path";

describe("workspace file lookup for a catalog", () => {
	it.each([
		["./src/a.ts", "src/a.ts"],
		["file:///repo/src/a.ts%3A42", "src/a.ts"],
		["C:\\repo\\src\\a.ts:9", "src/a.ts"],
		["a.ts#L12-L18", "src/a.ts"],
		["index.ts", undefined],
		["missing.ts", undefined],
		["https://example.com/src/a.ts", undefined],
	])("preserves repeated resolution of %s", (reference, expected) => {
		const find = createWorkspaceFileLookup(["src/a.ts", "frontend/index.ts", "backend/index.ts"]);
		expect(find(reference)).toBe(expected);
		expect(find(reference)).toBe(expected);
	});

	it("keeps catalogs independent when files appear, disappear, or become ambiguous", () => {
		const before = createWorkspaceFileLookup(["src/a.ts"]);
		expect(before("new.ts")).toBeUndefined();
		expect(before("a.ts")).toBe("src/a.ts");
		const after = createWorkspaceFileLookup(["src/new.ts", "src/a.ts", "other/a.ts"]);
		expect(after("new.ts")).toBe("src/new.ts");
		expect(after("a.ts")).toBeUndefined();
		expect(createWorkspaceFileLookup([])("a.ts")).toBeUndefined();
	});

	it("continues resolving after a long stream of distinct references", () => {
		const find = createWorkspaceFileLookup(["src/a.ts"]);
		expect(find("a.ts")).toBe("src/a.ts");
		for (let i = 0; i < 1100; i++) expect(find(`missing${i}.ts`)).toBeUndefined();
		expect(find("a.ts")).toBe("src/a.ts");
	});

	it("preserves exact precedence, suffix disambiguation, and duplicate ambiguity", () => {
		const find = createWorkspaceFileLookup([
			" ./src/index.ts ", "src/index.ts", "lib/index.ts", "src/only.ts", "copies/only.ts",
			"src/duplicate.ts", "src/duplicate.ts", "windows\\unique.ts", "notes/",
		]);
		expect(find("src/index.ts")).toBe(" ./src/index.ts ");
		expect(find("index.ts")).toBeUndefined();
		expect(find("/repo/src/only.ts:12")).toBe("src/only.ts");
		expect(find("elsewhere/only.ts")).toBeUndefined();
		expect(find("duplicate.ts")).toBeUndefined();
		expect(find("src/duplicate.ts")).toBe("src/duplicate.ts");
		expect(find("unique.ts")).toBe("windows\\unique.ts");
		expect(find("/repo/notes/")).toBe("notes/");
	});

	it("does not match shell commands by basename or suffix while keeping path lookups working", () => {
		const paths = [
			"src/a.ts",
			"src/a file.ts",
			"frontend/src/renderer/components/chat/SessionChatSurface.test.tsx",
			"frontend/src/renderer/components/chat/ChatWorkspace.test.tsx",
		];
		const find = createWorkspaceFileLookup(paths);
		const nonMatches = [
			"vitest run src/renderer/components/chat/SessionChatSurface.test.tsx src/renderer/components/chat/ChatWorkspace.test.tsx",
			"vitest run ./src/a.ts",
			"cat /repo/src/a.ts",
			"/Users/me/repo/src/a.ts /Users/me/repo/src/b.ts",
			"/repo/src/b.ts /src/a.ts",
			"C:\\repo\\src\\b.ts C:\\repo\\src\\a.ts",
			"/usr/bin/vitest ./src/a.ts",
			"/usr/bin/vitest ../src/a.ts",
		];
		for (const reference of nonMatches) {
			expect(find(reference), reference).toBeUndefined();
			expect(findWorkspaceFilePath(reference, paths), reference).toBeUndefined();
		}
		expect(find("/Users/My Name/repo/src/a.ts")).toBe("src/a.ts");
		expect(findWorkspaceFilePath("/Users/My Name/repo/src/a.ts", paths)).toBe("src/a.ts");
		expect(find("C:/Users/My Name/repo/src/a.ts")).toBe("src/a.ts");
		expect(findWorkspaceFilePath("C:/Users/My Name/repo/src/a.ts", paths)).toBe("src/a.ts");
		expect(find("dist/a file.ts")).toBe("src/a file.ts");
		expect(findWorkspaceFilePath("dist/a file.ts", paths)).toBe("src/a file.ts");
	});

	it("matches the linear resolver across path forms and catalog collisions", () => {
		const catalogs = [
			[], [""], ["/", ""], ["src/a.ts", "b.ts", "dir/", " spaced/file.ts "],
			["a.ts", "lib/a.ts", "./src/a.ts", "other\\a.ts", "./src/a.ts"],
			["C:\\repo\\src\\a.ts", "src/b.ts", "./percent%20name.ts", "docs/hello world.md"],
		];
		for (const paths of catalogs) {
			const find = createWorkspaceFileLookup(paths);
			const references = ["", "./", "/", "missing.ts", "https://host/a.ts", "//host/a.ts", "file://[", ...paths];
			for (const path of paths) {
				const normalized = normalizeWorkspaceFileReference(path);
				const base = normalized.split("/").at(-1) ?? "";
				references.push(normalized, base, `./${normalized}`, `/repo/${normalized}`, `${normalized}:12:3`,
					`${normalized}#L2-L9`, `file:///repo/${encodeURI(normalized)}`, `C:\\repo\\${normalized.replaceAll("/", "\\")}`);
			}
			for (const reference of references) {
				expect(find(reference), `${JSON.stringify(paths)}: ${reference}`).toBe(findWorkspaceFilePath(reference, paths));
			}
		}
	});
});

describe("workspace file lookup for a case-insensitive host", () => {
	const paths = ["packages/server/src/cloud/http.ts", "docs/Readme.md"];
	const caseInsensitive = { caseInsensitive: true };
	const lookups = [
		(reference: string, catalog: readonly string[], options?: { caseInsensitive?: boolean }) => findWorkspaceFilePath(reference, catalog, options),
		(reference: string, catalog: readonly string[], options?: { caseInsensitive?: boolean }) => createWorkspaceFileLookup(catalog, options)(reference),
	];

	it.each(lookups)("resolves a unique case-only match without changing the catalog's spelling", (find) => {
		expect(find("Cloud/HTTP.ts", paths, caseInsensitive)).toBe("packages/server/src/cloud/http.ts");
		expect(find("cloud/HTTP.ts#L12", paths, caseInsensitive)).toBe("packages/server/src/cloud/http.ts");
		expect(find("PACKAGES/SERVER/SRC/CLOUD/HTTP.TS", paths, caseInsensitive)).toBe("packages/server/src/cloud/http.ts");
		expect(find("SRC/INDEX.TS", ["src/index.ts", "lib/index.ts"], caseInsensitive)).toBe("src/index.ts");
		expect(find("README.MD", paths, caseInsensitive)).toBe("docs/Readme.md");
		expect(find("docs/readme.md", paths, caseInsensitive)).toBe("docs/Readme.md");
	});

	it.each(lookups)("keeps exact matches first and leaves case-sensitive hosts unchanged", (find) => {
		expect(find("src/index.ts", ["src/Index.ts", "src/index.ts"], caseInsensitive)).toBe("src/index.ts");
		expect(find("Cloud/HTTP.ts", paths)).toBeUndefined();
		expect(find("Cloud/HTTP.ts", paths, { caseInsensitive: false })).toBeUndefined();
	});

	it.each(lookups)("prefers a case-insensitive whole path to a same-named root file", (find) => {
		expect(find("Docs/README.md", ["README.md", "docs/README.md"], caseInsensitive)).toBe("docs/README.md");
		expect(find("SRC/Index.ts", ["index.ts", "src/index.ts"], caseInsensitive)).toBe("src/index.ts");
		expect(find("Docs/README.md", ["README.md", "docs/README.md", "DOCS/README.md"], caseInsensitive)).toBeUndefined();
		expect(find("Docs/README.md", ["README.md", "docs/README.md"])).toBe("README.md");
	});

	it.each(lookups)("preserves ambiguity instead of choosing a case variant", (find) => {
		expect(find("A.TS", ["src/A.ts", "lib/A.ts"], caseInsensitive)).toBeUndefined();
		expect(find("SRC/A.TS", ["x/Src/A.ts", "y/src/a.ts"], caseInsensitive)).toBeUndefined();
		expect(find("SRC/a.ts", ["x/src/a.ts", "y/src/A.ts"], caseInsensitive)).toBeUndefined();
		expect(find("Index.TS", ["src/index.ts", "SRC/INDEX.TS"], caseInsensitive)).toBeUndefined();
		expect(find("SRC/a.ts", ["src/A.ts", "lib/b.ts"], caseInsensitive)).toBe("src/A.ts");
	});

	it.each(lookups)("still refuses shell commands and keeps the reference's line", (find) => {
		expect(find("vitest run SRC/A.TS", ["src/a.ts"], caseInsensitive)).toBeUndefined();
		const reference = "Cloud/HTTP.ts:12:3";
		expect(find(reference, paths, caseInsensitive)).toBe("packages/server/src/cloud/http.ts");
		expect(workspaceFileReferenceLine(reference)).toBe(12);
	});

	it("recognizes Windows workspace roots for local and remote hosts", () => {
		expect(isWindowsWorkspacePath("C:\\Users\\me\\repo")).toBe(true);
		expect(isWindowsWorkspacePath("D:/work/repo")).toBe(true);
		expect(isWindowsWorkspacePath("\\\\server\\share\\repo")).toBe(true);
		expect(isWindowsWorkspacePath("/Users/me/repo")).toBe(false);
		expect(isWindowsWorkspacePath("")).toBe(false);
		expect(isWindowsWorkspacePath(undefined)).toBe(false);
	});

	it.each([["windows", true], ["win32", true], ["Windows", true], ["linux", false], ["darwin", false], [undefined, false]] as const)(
		"detects Windows file system platform %s as %s",
		(platform, expected) => expect(isWindowsFileSystemPlatform(platform)).toBe(expected),
	);
});

describe("matchWorkspaceFilePath", () => {
	const files = [
		{ path: "src/a.ts", status: "modified" as const, additions: 1, deletions: 0, binary: false, size: 12 },
		{ path: "docs/report.md", status: "added" as const, additions: 10, deletions: 0, binary: false, size: 40 },
	];

	it("matches an exact workspace path", () => {
		expect(matchWorkspaceFilePath("src/a.ts", files)).toBe("src/a.ts");
	});

	it("matches a basename from a turn diff", () => {
		expect(matchWorkspaceFilePath("report.md", files)).toBe("docs/report.md");
	});

	it("matches a suffix path", () => {
		expect(matchWorkspaceFilePath("a.ts", files)).toBe("src/a.ts");
	});

	it("normalizes leading ./", () => {
		expect(matchWorkspaceFilePath("./src/a.ts", files)).toBe("src/a.ts");
	});

	it("strips editor line locations before matching", () => {
		expect(matchWorkspaceFilePath("src/a.ts:42:7", files)).toBe("src/a.ts");
		expect(matchWorkspaceFilePath("docs/report.md#L12-L18", files)).toBe("docs/report.md");
	});

	it("resolves encoded absolute file urls against workspace files", () => {
		expect(
			matchWorkspaceFilePath("file:///Users/me/project/docs/report.md%3A42", files),
		).toBe("docs/report.md");
	});

	it("keeps an absolute reference as the open target instead of its file-list match", () => {
		expect(workspaceFileOpenTarget("/other-repo/src/a.ts:12", "src/a.ts")).toBe("/other-repo/src/a.ts");
		expect(workspaceFileOpenTarget("file:///other-repo/src/a.ts", "src/a.ts")).toBe("/other-repo/src/a.ts");
		expect(workspaceFileOpenTarget("C:\\repo\\src\\a.ts", "src/a.ts")).toBe("C:/repo/src/a.ts");
		expect(workspaceFileOpenTarget("C:%5Crepo%5Csrc%5Ca.ts#L7", "src/a.ts")).toBe("C:/repo/src/a.ts");
		expect(workspaceFileOpenTarget("a.ts:12", "src/a.ts")).toBe("src/a.ts");
		expect(workspaceFileOpenTarget("./src/a.ts", "src/a.ts")).toBe("src/a.ts");
	});

	it("recognizes absolute file references", () => {
		expect(isAbsoluteFileReference("/Users/me/repo/src/app.ts")).toBe(true);
		expect(isAbsoluteFileReference("~/notes/plan.md")).toBe(true);
		expect(isAbsoluteFileReference("C:/repo/src/app.ts")).toBe(true);
		expect(isAbsoluteFileReference("src/app.ts")).toBe(false);
		expect(isAbsoluteFileReference("./src/app.ts")).toBe(false);
	});

	it("falls back to the normalized request when nothing matches", () => {
		expect(matchWorkspaceFilePath("missing.txt", files)).toBe("missing.txt");
	});

	it("disambiguates duplicate basenames with a path suffix", () => {
		const duplicateFiles = [
			...files,
			{ path: "frontend/index.ts", status: "modified" as const, additions: 1, deletions: 0, binary: false, size: 12 },
			{ path: "backend/index.ts", status: "modified" as const, additions: 1, deletions: 0, binary: false, size: 12 },
		];
		expect(matchWorkspaceFilePath("frontend/index.ts", duplicateFiles)).toBe("frontend/index.ts");
		expect(matchWorkspaceFilePath("backend/index.ts", duplicateFiles)).toBe("backend/index.ts");
	});

	it("only resolves a basename when it is unambiguous", () => {
		expect(findWorkspaceFilePath("index.ts:10", ["frontend/index.ts", "backend/index.ts"])).toBeUndefined();
	});

	it("recognizes explicit local links without mistaking urls for files", () => {
		expect(explicitWorkspaceFilePath("/repo/src/new.ts:12")).toBe("/repo/src/new.ts");
		expect(explicitWorkspaceFilePath("docs/new.ts#L4")).toBe("docs/new.ts");
		expect(explicitWorkspaceFilePath("NEW.md:5")).toBe("NEW.md");
		expect(explicitWorkspaceFilePath("NEW.md")).toBeUndefined();
		expect(explicitWorkspaceFilePath("127.0.0.1:8080")).toBeUndefined();
		expect(explicitWorkspaceFilePath("localhost.dev:3000")).toBeUndefined();
		expect(explicitWorkspaceFilePath("https://example.com/docs/new.ts")).toBeUndefined();
		expect(explicitWorkspaceFilePath("//example.com/docs/new.ts")).toBeUndefined();
		expect(explicitWorkspaceFilePath("mailto:dev@example.com")).toBeUndefined();
	});

	it.each([
		["~\\$235/mo", true],
		["\\$235", true],
		["\\$.50/hr", true],
		["~/$235/mo", false],
		["src/routes/$id.tsx", false],
		["src\\$lib\\a.ts", false],
		["docs\\$2024\\report.md", false],
		["C:/build\\$2\\out.txt", false],
		["~\\$1\\notes.txt", false],
		["~\\$12.5\\notes.txt", false],
		["C:\\$Recycle.Bin\\S-1\\notes.txt", false],
		["\\\\server\\share\\$1\\a.txt", false],
	])("reads a Markdown-escaped amount apart from a path: %s", (text, escaped) => {
		expect(escapesCurrency(text)).toBe(escaped);
	});

	it("does not match a web url by its path suffix", () => {
		expect(findWorkspaceFilePath("https://example.com/src/a.ts", ["src/a.ts"])).toBeUndefined();
	});

	it("normalizes Windows file references", () => {
		expect(normalizeWorkspaceFileReference("C:\\repo\\src\\app.ts:9")).toBe("C:/repo/src/app.ts");
	});

	it("extracts editor line locations without confusing columns or ranges", () => {
		expect(workspaceFileReferenceLine("src/app.ts:42")).toBe(42);
		expect(workspaceFileReferenceLine("src/app.ts:42:7")).toBe(42);
		expect(workspaceFileReferenceLine("src/app.ts#L12-L18")).toBe(12);
		expect(workspaceFileReferenceLine("file:///repo/src/app.ts%3A27")).toBe(27);
		expect(workspaceFileReferenceLine("src/app.ts")).toBeUndefined();
	});
});

describe("namedPath", () => {
	const isDir = createWorkspaceDirLookup(["public/catalog/a.jpg", "src/lib/supabase/client.ts"]);

	it("names files by extension, whether or not they open", () => {
		expect(namedPath("middleware.ts")).toEqual({ kind: "file", iconPath: "middleware.ts" });
		expect(namedPath("global-error.tsx")).toEqual({ kind: "file", iconPath: "global-error.tsx" });
		expect(namedPath("src/app/page.tsx:12")).toEqual({ kind: "file", iconPath: "page.tsx" });
		expect(namedPath(".env.local")).toEqual({ kind: "file", iconPath: ".env.local" });
		expect(namedPath("tasks/b6x6u8ikl.output")).toEqual({ kind: "file", iconPath: "b6x6u8ikl.output" });
	});

	it("keeps a shortened name's extension for its icon", () => {
		expect(namedPath("photo-1416879595882-…jpg")).toEqual({ kind: "file", iconPath: "photo-1416879595882-….jpg" });
	});

	it("names folders by a trailing slash or by the workspace", () => {
		expect(namedPath("src/lib/supabase/", isDir)).toEqual({ kind: "dir", name: "supabase" });
		expect(namedPath("public/catalog", isDir)).toEqual({ kind: "dir", name: "catalog" });
		expect(namedPath("public/nothing", isDir)).toBeUndefined();
	});

	it("names a folder with a file's extension as a folder when the workspace has it", () => {
		const dirs = createWorkspaceDirLookup(["packages/socket.js/index.ts"]);
		expect(namedPath("packages/socket.js", dirs)).toEqual({ kind: "dir", name: "socket.js" });
		expect(namedPath("packages/other.js", dirs)).toEqual({ kind: "file", iconPath: "other.js" });
	});

	it("reads Windows backslash paths like their slash twins", () => {
		expect(namedPath("src\\cart.js")).toEqual({ kind: "file", iconPath: "cart.js" });
		expect(namedPath("src\\lib\\supabase\\")).toEqual({ kind: "dir", name: "supabase" });
		expect(namedPath("public\\catalog", isDir)).toEqual({ kind: "dir", name: "catalog" });
		expect(namedPath("console.log", isDir)).toBeUndefined();
	});

	it("leaves code alone", () => {
		for (const code of ["process.env", "arr.map", "--resume", "user.name", "npm run dev", "fn()", "https://a.b/c.ts", "..", "./"]) {
			expect(namedPath(code, isDir)).toBeUndefined();
		}
	});

	it("leaves member access alone even when it ends in a file extension", () => {
		for (const code of ["console.log", "Math.log", "res.json", "mu.Lock", "node.js", "foo.c", ".then", ".length"]) {
			expect(namedPath(code, isDir), code).toBeUndefined();
		}
	});

	it("still names bare files that read as file names", () => {
		for (const name of ["package.json", "yarn.lock", "server-2.log", "cart_page.js", "app.config.json", "README.md", "cart.ts"]) {
			expect(namedPath(name)?.kind, name).toBe("file");
		}
		// A step's target is a real path, so a short name counts there.
		expect(namedPath("cart.js", undefined, { known: true })).toEqual({ kind: "file", iconPath: "cart.js" });
	});

	it("names a bare file with a line number", () => {
		expect(namedPath("cart-page.js:42")).toEqual({ kind: "file", iconPath: "cart-page.js" });
		expect(namedPath("package.json:7:3")).toEqual({ kind: "file", iconPath: "package.json" });
	});

	it("names dot-folders as folders and dotfiles as files", () => {
		expect(namedPath(".github")).toEqual({ kind: "dir", name: ".github" });
		expect(namedPath(".vscode")).toEqual({ kind: "dir", name: ".vscode" });
		expect(namedPath(".gitignore")).toEqual({ kind: "file", iconPath: ".gitignore" });
		expect(namedPath(".eslintrc")).toEqual({ kind: "file", iconPath: ".eslintrc" });
	});
});
