// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ checkCloneDestination: vi.fn(), prepareClone: vi.fn(), keepClone: vi.fn() }));
vi.mock("../localProject/api", () => api);
vi.mock("../localProject/newLocalProject", () => ({ DEFAULT_CLONE_PARENT: "~/ao/projects", repositoryNameFromUrl: () => "api" }));

import { cloneOntoMachine } from "./cloneRepo";

const config = {} as never;
const url = "https://github.com/acme/api.git";

describe("cloneOntoMachine", () => {
	beforeEach(() => {
		for (const mock of Object.values(api)) mock.mockReset();
		api.prepareClone.mockResolvedValue({ path: "/ao/api", preparationId: "p1" });
		api.keepClone.mockResolvedValue(undefined);
	});

	it("keeps a fresh clone on a machine that can release it", async () => {
		api.checkCloneDestination.mockResolvedValue({ path: "/ao/api", exists: false, canUseExisting: false });
		await expect(cloneOntoMachine(config, url)).resolves.toBe("/ao/api");
		expect(api.keepClone).toHaveBeenCalledWith(config, { path: "/ao/api", preparationId: "p1" });
	});

	it("never releases a clone on an older machine, which would delete it", async () => {
		api.checkCloneDestination.mockResolvedValue(undefined);
		await expect(cloneOntoMachine(config, url)).resolves.toBe("/ao/api");
		expect(api.keepClone).not.toHaveBeenCalled();
	});

	it("takes the clone already there, and refuses another folder of that name", async () => {
		api.checkCloneDestination.mockResolvedValue({ path: "/ao/api", exists: true, canUseExisting: true });
		await expect(cloneOntoMachine(config, url)).resolves.toBe("/ao/api");
		api.checkCloneDestination.mockResolvedValue({ path: "/ao/api", exists: true, canUseExisting: false });
		await expect(cloneOntoMachine(config, url)).rejects.toThrow("already has another folder called api");
		expect(api.prepareClone).not.toHaveBeenCalled();
	});
});
