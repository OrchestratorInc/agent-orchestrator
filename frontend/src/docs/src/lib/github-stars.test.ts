import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ok = (count: number) => new Response(JSON.stringify({ stargazers_count: count }), { status: 200 });

async function load() {
  vi.resetModules();
  return import("./github-stars");
}

describe("githubStars", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function authorization(call: number) {
    const headers = fetchMock.mock.calls[call]?.[1]?.headers as Record<string, string>;
    return headers.Authorization;
  }

  it("sends GITHUB_TOKEN when it is set", async () => {
    vi.stubEnv("GITHUB_TOKEN", "token-123");
    fetchMock.mockResolvedValue(ok(16014));
    const { githubStars } = await load();
    await expect(githubStars()).resolves.toBe(16014);
    expect(authorization(0)).toBe("Bearer token-123");
  });

  it("asks anonymously without a token", async () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    fetchMock.mockResolvedValue(ok(12));
    const { githubStars } = await load();
    await expect(githubStars()).resolves.toBe(12);
    expect(authorization(0)).toBeUndefined();
  });

  it("retries anonymously when GitHub rejects the token", async () => {
    vi.stubEnv("GITHUB_TOKEN", "expired");
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 401 })).mockResolvedValueOnce(ok(7));
    const { githubStars } = await load();
    await expect(githubStars()).resolves.toBe(7);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(authorization(1)).toBeUndefined();
  });

  it("is undefined when GitHub can't be reached", async () => {
    fetchMock.mockRejectedValue(new Error("offline"));
    const { githubStars } = await load();
    await expect(githubStars()).resolves.toBeUndefined();
  });
});

describe("compactCount", () => {
  it("shortens thousands to one decimal, rounding down", async () => {
    const { compactCount } = await load();
    expect(compactCount(999)).toBe("999");
    expect(compactCount(1250)).toBe("1.2k");
    expect(compactCount(16014)).toBe("16k");
  });
});
