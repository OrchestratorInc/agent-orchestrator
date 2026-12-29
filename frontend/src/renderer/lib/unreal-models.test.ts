import { afterEach, expect, it, vi } from "vitest";
import type { AgentModelCatalog } from "../hooks/useAgentModelsQuery";
import { withOpenRouterModels } from "./unreal-models";

const base = { models: [{ id: "openrouter/auto", label: "Auto", isDefault: true }] } as AgentModelCatalog;
afterEach(() => { vi.unstubAllGlobals(); });

it("keeps the default and adds unique public models without a credential", async () => {
	const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [
		{ id: "openrouter/auto" }, { id: "vendor/model:free" }, { id: "vendor/paid" }, { id: "vendor/paid" }, null, { id: "bad id" }, { id: "~vendor/latest" },
	] }) });
	vi.stubGlobal("fetch", request);
	const paid = await withOpenRouterModels({ ...base, models: [{ id: "vendor/paid", label: "Paid", isDefault: true }] }, true);
	expect(paid.models.map(model => model.id)).toEqual(["vendor/paid", "openrouter/auto", "vendor/model:free", "~vendor/latest"]);
	const result = await withOpenRouterModels(base, true);
	expect(request).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", expect.objectContaining({ credentials: "omit", referrerPolicy: "no-referrer" }));
	expect(request.mock.calls[0][1].headers).toBeUndefined();
	expect(result.models.map(model => model.id)).toEqual(["openrouter/auto", "vendor/model:free", "vendor/paid", "~vendor/latest"]);
});
it("skips other providers and preserves the initial catalog when offline", async () => {
	const request = vi.fn().mockRejectedValue(new Error("offline"));
	vi.stubGlobal("fetch", request);
	await withOpenRouterModels(base, false);
	expect(request).not.toHaveBeenCalled();
	expect(await withOpenRouterModels(base, true)).toBe(base);
});
