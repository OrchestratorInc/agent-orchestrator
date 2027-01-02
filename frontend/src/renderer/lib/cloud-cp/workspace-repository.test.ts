// @vitest-environment node
import { describe, expect, it } from "vitest";
import { joinWorkspaceRepositoryPath, splitWorkspaceRepositoryPath } from "./workspace-repository";

describe("workspace repository scoping", () => {
	it("addresses sibling files as ../<repository>/<path>", () => {
		expect(joinWorkspaceRepositoryPath("11x", "src/a.ts")).toBe("../11x/src/a.ts");
		expect(joinWorkspaceRepositoryPath(undefined, "src/a.ts")).toBe("src/a.ts");
		expect(splitWorkspaceRepositoryPath("../11x/src/a.ts")).toEqual({ repository: "11x", path: "src/a.ts" });
		expect(splitWorkspaceRepositoryPath("src/a.ts")).toEqual({ path: "src/a.ts" });
	});
});
