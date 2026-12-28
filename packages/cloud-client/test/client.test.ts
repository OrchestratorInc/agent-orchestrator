import { describe, expect, it, vi } from "vitest";

import {
  CloudApiError,
  createCloudClient,
  createWorkerClient,
  type AgentProfile,
  type ClientEvent,
  type PullRequestSummary,
  type SessionReviewState,
} from "../src/index.js";

describe("CloudClient", () => {
  it("redeems a workspace ticket with the same pane request ID", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ ticket: "issued" }));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });
    const terminalId = "26558454-8abe-41df-9363-b661eeafce23";
    const { ticket } = await client.createTerminalTicket("org", "session", "workspace", { terminalId });
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ kind: "workspace", terminalId }));
    const ordinary = "wss://cloud.test/api/cloud/v1/terminal?ticket=issued&after=0&kind=workspace";
    expect(client.terminalUrl(ticket)).toBe(ordinary);
    expect(client.terminalUrl(ticket, { terminalId })).toBe(ordinary + "&terminalId=" + terminalId);
  });
  it("loads normalized project settings and preserves PATCH omissions", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ project: { id: "project" } }));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });
    await client.getProject("org/1", "project/1");
    await client.updateProjectSettings("org/1", "project/1", { config: { reviewers: [{ harness: "claude-code", agentConfig: { model: "review-model", effort: "high", permissions: "auto" } }] } });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/settings");
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ config: { reviewers: [{ harness: "claude-code", agentConfig: { model: "review-model", effort: "high", permissions: "auto" } }] } }));
    await client.updateProjectSettings("org/1", "project/1", { config: { worker: null, orchestrator: null } });
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe('{"config":{"worker":null,"orchestrator":null}}');
  });
  it("creates orchestrators and changes their identity, repositories and chat", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ project: { id: "project" }, repositories: [] }));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });
    await client.createOrchestrator("org/1", { name: "Nova", color: "violet", orchestratorId: "6b1f1c1e-0000-4000-8000-000000000001" }, { idempotencyKey: "key-1" });
    await client.setOrchestratorIdentity("org/1", "project/1", { objective: "Ship it", setUp: true });
    await client.setOrchestratorMode("org/1", "project/1", "v2");
    await client.listProjectRepositories("org/1", "project/1");
    await client.addProjectRepository("org/1", "project/1", { githubRepositoryId: "42" });
    await client.removeProjectRepository("org/1", "project/1", "api/v2");
    await client.ensureChatOrchestrator("org/1", "project/1", { harness: "codex" });
    const calls = fetchMock.mock.calls.map(([url, init]) => [init?.method ?? "GET", String(url)]);
    expect(calls).toEqual([
      ["POST", "https://cloud.test/api/cloud/v1/orgs/org%2F1/orchestrators"],
      ["PATCH", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/identity"],
      ["PATCH", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/orchestrator-mode"],
      ["GET", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/repos"],
      ["POST", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/repos"],
      ["DELETE", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/repos/api%2Fv2"],
      ["POST", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/orchestrator/ensure-chat"],
    ]);
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Idempotency-Key")).toBe("key-1");
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe('{"mode":"v2"}');
    expect(fetchMock.mock.calls[4]?.[1]?.body).toBe('{"githubRepositoryId":"42"}');
  });
  it("lists and decides repository requests", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ repositoryRequests: [] }));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });
    await client.listProjectRepositoryRequests("org/1", "project/1");
    await client.listProjectRepositoryRequests("org/1", "project/1", { status: "pending", sessionId: "s/1" });
    await client.approveRepositoryRequest("org/1", "request/1");
    await client.declineRepositoryRequest("org/1", "request/1");
    const calls = fetchMock.mock.calls.map(([url, init]) => [init?.method ?? "GET", String(url)]);
    expect(calls).toEqual([
      ["GET", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/repository-requests"],
      ["GET", "https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/repository-requests?status=pending&sessionId=s%2F1"],
      ["POST", "https://cloud.test/api/cloud/v1/orgs/org%2F1/repository-requests/request%2F1/approve"],
      ["POST", "https://cloud.test/api/cloud/v1/orgs/org%2F1/repository-requests/request%2F1/decline"],
    ]);
  });
  it("loads the authenticated account and organization memberships", async () => {
    const account = {
      user: {
        id: "aa4c5117-d075-4a4e-a384-149e75f7dc45",
        email: "alice@example.com",
        displayName: "Alice",
        authProvider: "workos",
      },
      organizations: [
        {
          id: "4165753c-c6ad-4ac2-8f12-e0cbb24d9750",
          slug: "acme",
          displayName: "Acme",
          role: "admin",
        },
      ],
    } as const;
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse(account),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.getCurrentAccount()).resolves.toEqual(account);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/me",
    );
  });

  it("requests durable deletion on the session resource", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse(
          {
            session: {
              id: "a9dc6493-bd04-4c03-bb45-55733ed83784",
              desiredState: "deleted",
            },
          },
          202,
        ),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.deleteSession(
      "4165753c-c6ad-4ac2-8f12-e0cbb24d9750",
      "a9dc6493-bd04-4c03-bb45-55733ed83784",
    );

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/4165753c-c6ad-4ac2-8f12-e0cbb24d9750/sessions/a9dc6493-bd04-4c03-bb45-55733ed83784",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("DELETE");
  });

  it("retries a session whose startup failed", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ session: { id: "session one" } }, 202),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.retrySessionStartup("org one", "session one");

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/org%20one/sessions/session%20one/startup-retry",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
  });

  it("updates editable project settings on the project resource", async () => {
    const project = {
      id: "project one",
      orgId: "org one",
      displayName: "Cloud API",
      repositoryUrl: "https://github.com/acme/cloud",
      defaultBranch: "develop",
      config: {},
      createdAt: "2026-08-12T00:00:00Z",
      updatedAt: "2026-08-12T01:00:00Z",
    };
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ project }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.updateProject("org one", "project one", {
        displayName: "Cloud API",
        defaultBranch: "develop",
      }),
    ).resolves.toEqual({ project });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/org%20one/projects/project%20one",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("PATCH");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      displayName: "Cloud API",
      defaultBranch: "develop",
    });
  });

  it("requests durable project deletion on the project resource", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse(
          { project: { id: "project one", deleted: true } },
          202,
        ),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.deleteProject("org one", "project one"),
    ).resolves.toEqual({
      project: { id: "project one", deleted: true },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/org%20one/projects/project%20one",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("DELETE");
  });

  it("lists runtime-supplied agent profiles for an organization", async () => {
    const profile: AgentProfile = {
      id: "runtime-agent",
      label: "Runtime Agent",
      capabilities: ["interface.chat", "model.custom"],
      availability: {
        available: false,
        installation: "installed",
        authentication: "unauthorized",
        organizationPolicy: "denied",
        reason: "Disabled for this organization.",
      },
    };
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ agents: [profile] }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.listAgents("tenant one/blue")).resolves.toEqual([
      profile,
    ]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one%2Fblue/agents",
    );
  });

  it("manages organization-scoped GitHub App installations and repositories", async () => {
    const installation = {
      id: "d9916dbe-486c-43ec-91b8-379419767719",
      githubInstallationId: "12345",
      accountLogin: "acme",
      accountType: "Organization",
      status: "active",
      repositorySelection: "selected",
      syncStatus: "ready",
      createdAt: "2026-08-11T00:00:00Z",
      updatedAt: "2026-08-11T00:00:00Z",
    } as const;
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse({ installations: [installation] }))
      .mockResolvedValueOnce(
        jsonResponse({
          installationUrl: "https://github.com/apps/ao/installations/new",
          expiresAt: "2026-08-11T00:10:00Z",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          items: [],
          page: { hasMore: false },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ installation }))
      .mockResolvedValueOnce(jsonResponse({ installation }))
      .mockResolvedValueOnce(jsonResponse({ project: { id: "project-1" } }));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.listGitHubInstallations("tenant one"),
    ).resolves.toEqual([installation]);
    await client.startGitHubInstallation("tenant one");
    await client.listGitHubRepositories("tenant one", {
      cursor: "next page",
      limit: 25,
    });
    await client.syncGitHubInstallation(
      "tenant one",
      "d9916dbe-486c-43ec-91b8-379419767719",
    );
    await client.disconnectGitHubInstallation(
      "tenant one",
      "d9916dbe-486c-43ec-91b8-379419767719",
    );
    await client.createProjectFromGitHub(
      "tenant one",
      { githubRepositoryId: "98765" },
      { idempotencyKey: "github-project-1" },
    );

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/github/installations",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/github/installations/start",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/github/repositories?cursor=next+page&limit=25",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/github/installations/d9916dbe-486c-43ec-91b8-379419767719/sync",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/github/installations/d9916dbe-486c-43ec-91b8-379419767719/disconnect",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/github/projects",
    ]);
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe("POST");
    expect(requestHeaders(fetchMock, 5).get("Idempotency-Key")).toBe(
      "github-project-1",
    );
  });

  it("manages user GitHub authorization and scratch project creation", async () => {
    const connection = {
      connected: true,
      login: "octocat",
      installations: [
        {
          githubInstallationId: "12345",
          accountLogin: "octocat",
          accountType: "User",
          repositorySelection: "all",
          canCreateRepository: true,
        },
      ],
    } as const;
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse(connection))
      .mockResolvedValueOnce(
        jsonResponse({
          authorizeUrl: "https://github.com/login/oauth/authorize",
          expiresAt: "2026-08-12T12:10:00Z",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          project: { id: "project-1" },
          repository: { githubRepositoryId: "98765" },
          session: { id: "session-1" },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.getGitHubUserConnection()).resolves.toEqual(connection);
    await client.startGitHubUserAuthorization();
    await client.createGitHubScratchProject(
      "tenant one",
      {
        displayName: "Scratch project",
        githubInstallationId: "12345",
        private: true,
        orchestrator: { harness: "claude-code", prompt: "Start here" },
      },
      { idempotencyKey: "scratch-project-1" },
    );
    await expect(client.disconnectGitHubUser()).resolves.toBeUndefined();

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://cloud.example.com/api/cloud/v1/github/user",
      "https://cloud.example.com/api/cloud/v1/github/user/authorize",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/projects/scratch",
      "https://cloud.example.com/api/cloud/v1/github/user",
    ]);
    expect(requestHeaders(fetchMock, 2).get("Idempotency-Key")).toBe(
      "scratch-project-1",
    );
    expect(fetchMock.mock.calls[3]?.[1]?.method).toBe("DELETE");
  });

  it("scopes and encodes organization and session URLs", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ session: {} }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com/",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.getSession("tenant one/blue", "session one?");

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one%2Fblue/sessions/session%20one%3F",
    );
  });

  it("lists artifacts and requests an access prefix", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, _init?: RequestInit) =>
        String(input).endsWith("/access")
          ? jsonResponse({ filesPrefix: "/api/cloud/v1/artifact-files/t/", expiresAt: "2026-10-16T00:30:00Z" })
          : jsonResponse({ artifacts: [] }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.listArtifacts("org", "session one")).resolves.toEqual({ artifacts: [] });
    await expect(client.getArtifactAccess("org", "session one")).resolves.toMatchObject({
      filesPrefix: "/api/cloud/v1/artifact-files/t/",
    });
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      "https://cloud.example.com/api/cloud/v1/orgs/org/sessions/session%20one/artifacts",
      "https://cloud.example.com/api/cloud/v1/orgs/org/sessions/session%20one/artifacts/access",
    ]);
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe("POST");
  });

  it("writes a workspace file through the typed client", async () => {
    const file = { path: "src/main.ts", content: "export {};\n", size: 11 };
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse(file),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.writeWorkspaceFile("tenant one", "session one", {
        path: file.path,
        content: file.content,
      }),
    ).resolves.toEqual(file);

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/sessions/session%20one/workspace/file",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("PUT");
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      path: file.path,
      content: file.content,
    });
  });

	 it("reads a Docker workspace file with its unified diff", async () => {
		const file = {
			path: "src/main.ts",
			status: "modified",
			additions: 1,
			deletions: 1,
			size: 12,
			binary: false,
			deleted: false,
			content: "export {}\n",
			contentTruncated: false,
			diff: "@@ -1 +1 @@\n-export {};\n+export {}\n",
			diffTruncated: false,
		} as const;
		const fetchMock = vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(file),
		);
		const client = createCloudClient({
			baseUrl: "https://cloud.example.com",
			getAccessToken: () => "access-token",
			fetch: fetchMock as typeof fetch,
		});

		await expect(client.readWorkspaceDiffFile("tenant one", "session one", file.path)).resolves.toEqual(file);
		expect(fetchMock.mock.calls[0]?.[0]).toBe(
			"https://cloud.example.com/api/cloud/v1/orgs/tenant%20one/sessions/session%20one/workspace/file/diff?path=src%2Fmain.ts",
		);
	});

  it("reads normalized pull requests and AO review state for a session", async () => {
    const pullRequest = {
      url: "github://o/r/pull/7",
      number: 7,
      title: "Cloud contract",
      state: "open",
      provider: "github",
      repository: "o/r",
      author: "alice",
      sourceBranch: "feat/cloud",
      targetBranch: "main",
      headSha: "current-sha",
      additions: 12,
      deletions: 3,
      changedFiles: 2,
      ci: { state: "passing", failingChecks: [] },
      review: {
        decision: "approved",
        hasUnresolvedHumanComments: false,
        unresolvedBy: [],
        reviews: [],
      },
      mergeability: {
        state: "mergeable",
        reasons: [],
        pullRequestUrl: "https://github.com/o/r/pull/7",
        conflictFiles: [],
      },
      updatedAt: "2026-08-09T12:00:00Z",
      observedAt: "2026-08-09T12:00:01Z",
      ciObservedAt: "2026-08-09T12:00:02Z",
      reviewObservedAt: "2026-08-09T12:00:03Z",
    } satisfies PullRequestSummary;
    const reviewState = {
      sessionId: "session one?",
      availableReviewerHarnesses: ["codex"],
      reviews: [
        {
          pullRequestUrl: pullRequest.url,
          pullRequestNumber: 7,
          title: pullRequest.title,
          targetSha: "current-sha",
          staleTargetSha: "stale-sha",
          status: "needs_review",
        },
      ],
      runs: [],
    } satisfies SessionReviewState;
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        jsonResponse({
          sessionId: "session one?",
          pullRequests: [pullRequest],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(reviewState));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.listSessionPullRequests("tenant", "session one?"),
    ).resolves.toEqual({
      sessionId: "session one?",
      pullRequests: [pullRequest],
    });
    await expect(
      client.getSessionReviewState("tenant", "session one?"),
    ).resolves.toEqual(reviewState);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session%20one%3F/pull-requests",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session%20one%3F/reviews",
    ]);
  });

  it("injects the latest access token into every request", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ providerConnections: [] }),
    );
    const getAccessToken = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("first-token")
      .mockResolvedValueOnce("second-token");
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken,
      fetch: fetchMock as typeof fetch,
    });

    await client.listProviderConnections("tenant");
    await client.listProviderConnections("tenant");

    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(requestHeaders(fetchMock, 0).get("Authorization")).toBe(
      "Bearer first-token",
    );
    expect(requestHeaders(fetchMock, 1).get("Authorization")).toBe(
      "Bearer second-token",
    );
  });

  it("connects and disconnects coding-agent credentials", async () => {
    const providerConnection = {
      id: "connection-1",
      provider: "claude-code",
      label: "default",
      config: { credentialType: "api_key" },
      validationState: "valid",
      createdAt: "2026-08-12T00:00:00Z",
      updatedAt: "2026-08-12T00:00:00Z",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ providerConnection }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.putAgentProviderConnection("tenant", "claude-code", {
        credentialType: "api_key",
        secret: "secret-value",
      }),
    ).resolves.toEqual({ providerConnection });
    await expect(
      client.deleteAgentProviderConnection("tenant", "claude-code"),
    ).resolves.toBeUndefined();

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/provider-connections/agents/claude-code",
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "PUT",
      body: JSON.stringify({
        credentialType: "api_key",
        secret: "secret-value",
      }),
    });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "DELETE" });
  });

  it("manages bring-your-own compute connections without reading secrets back", async () => {
    const connection = {
      id: "11111111-1111-4111-8111-111111111111",
      provider: "daytona",
      label: "Team Daytona",
      config: { region: "us" },
      createdAt: "2026-12-04T00:00:00Z",
      validation: { state: "unvalidated", checkedAt: null },
      prepare: { state: "none", updatedAt: null },
      sessionsActive: 0,
    };
    const provider = {
      type: "daytona",
      label: "Daytona",
      capabilities: { pause: true, snapshot: true, maxLifetimeMinutes: null, regions: ["us", "eu"], sizes: [], gpu: false },
      fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ providers: [provider] }))
      .mockResolvedValueOnce(jsonResponse({ connections: [connection] }))
      .mockResolvedValueOnce(jsonResponse(connection, 201))
      .mockResolvedValueOnce(jsonResponse(connection))
      .mockResolvedValueOnce(jsonResponse(connection))
      .mockResolvedValueOnce(jsonResponse({ ...connection, validation: { state: "valid", checkedAt: "2026-12-04T00:01:00Z" } }))
      .mockResolvedValueOnce(jsonResponse({ ...connection, prepare: { state: "running", updatedAt: "2026-12-04T00:02:00Z" } }, 202))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });
    const id = connection.id;

    await expect(client.listComputeProviders("tenant")).resolves.toEqual([provider]);
    await expect(client.listComputeConnections("tenant")).resolves.toEqual([connection]);
    await expect(client.createComputeConnection("tenant", {
      provider: "daytona", label: "Team Daytona", config: { region: "us" }, secrets: { apiKey: "key-value" },
    })).resolves.toEqual(connection);
    await expect(client.getComputeConnection("tenant", id)).resolves.toEqual(connection);
    await client.updateComputeConnection("tenant", id, { secrets: { apiKey: "rotated" } });
    await expect(client.validateComputeConnection("tenant", id)).resolves.toMatchObject({ validation: { state: "valid" } });
    await expect(client.prepareComputeConnection("tenant", id)).resolves.toMatchObject({ prepare: { state: "running" } });
    await expect(client.deleteComputeConnection("tenant", id, { force: true })).resolves.toBeUndefined();

    const base = "https://cloud.example.com/api/cloud/v1/orgs/tenant/compute";
    const calls = fetchMock.mock.calls as Array<[string, RequestInit]>;
    expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      `GET ${base}/providers`,
      `GET ${base}/connections`,
      `POST ${base}/connections`,
      `GET ${base}/connections/${id}`,
      `PATCH ${base}/connections/${id}`,
      `POST ${base}/connections/${id}/validate`,
      `POST ${base}/connections/${id}/prepare`,
      `DELETE ${base}/connections/${id}?force=true`,
    ]);
    // Requests that carry secrets are never cached.
    expect(calls[2]?.[1]).toMatchObject({ cache: "no-store" });
    expect(calls[4]?.[1]).toMatchObject({ cache: "no-store", body: JSON.stringify({ secrets: { apiKey: "rotated" } }) });
    expect(calls[0]?.[1].cache).toBeUndefined();
  });

  it("reads and changes the signed-in user's data retention, dry run first", async () => {
    const retention = {
      retentionDays: 180,
      defaultDays: 180,
      followsDefault: true,
      options: [30, 60, 90, 180, 365],
      updatedAt: null,
    };
    const chosen = { ...retention, retentionDays: 30, followsDefault: false, updatedAt: "2026-11-15T10:00:00Z", sessionsToDelete: 12 };
    const fetchMock = vi
      .fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(retention))
      .mockResolvedValueOnce(jsonResponse(retention))
      .mockResolvedValueOnce(jsonResponse({ ...retention, sessionsToDelete: 12 }))
      .mockResolvedValueOnce(jsonResponse(chosen))
      .mockResolvedValueOnce(jsonResponse({ ...retention, updatedAt: "2026-11-16T10:00:00Z", sessionsToDelete: 0 }));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });

    await expect(client.getDataRetention()).resolves.toEqual(retention);
    await expect(client.putDataRetention({ retentionDays: 30, dryRun: true }))
      .resolves.toMatchObject({ retentionDays: 180, sessionsToDelete: 12 });
    await expect(client.putDataRetention({ retentionDays: 30, dryRun: false }))
      .resolves.toMatchObject({ retentionDays: 30, followsDefault: false, updatedAt: "2026-11-15T10:00:00Z", sessionsToDelete: 12 });
    // null goes back to the deployment's default.
    await expect(client.putDataRetention({ retentionDays: null }))
      .resolves.toMatchObject({ retentionDays: 180, followsDefault: true, sessionsToDelete: 0 });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cloud.test/api/cloud/v1/me/data-retention");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "GET" });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://cloud.test/api/cloud/v1/me/data-retention");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: "PUT", body: JSON.stringify({ retentionDays: 30, dryRun: true }) });
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ method: "PUT", body: JSON.stringify({ retentionDays: 30, dryRun: false }) });
    expect(fetchMock.mock.calls[3]?.[1]).toMatchObject({ method: "PUT", body: JSON.stringify({ retentionDays: null }) });
  });

  it("edits the profile, uploads its picture and deletes the account", async () => {
    const profile = {
      id: "00000000-0000-4000-8000-000000000001", email: "ada@example.com", displayName: "Ada", providerDisplayName: "Ada L",
      displayNameCustom: true, avatarUrl: null, avatarSource: "none",
      avatarUpload: { enabled: true, maxBytes: 2097152, maxDimension: 4096, contentTypes: ["image/png", "image/jpeg", "image/webp"] },
    };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(profile))
      .mockResolvedValueOnce(jsonResponse(profile))
      .mockResolvedValueOnce(jsonResponse(profile))
      .mockResolvedValueOnce(jsonResponse({ ...profile, avatarSource: "uploaded" }))
      .mockResolvedValueOnce(jsonResponse(profile))
      .mockResolvedValueOnce(jsonResponse({ status: "finishing", deletedAt: "2026-12-18T10:00:00Z" }));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });

    await expect(client.getProfile()).resolves.toEqual(profile);
    await client.updateProfile({ displayName: "Ada" });
    const image = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    await expect(client.putProfileAvatar(image)).resolves.toMatchObject({ avatarSource: "uploaded" });
    await client.deleteProfileAvatar();
    await expect(client.deleteAccount({ confirmation: "ada@example.com" })).resolves.toMatchObject({ status: "finishing" });

    expect(fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`)).toEqual([
      "GET https://cloud.test/api/cloud/v1/me/profile",
      "PATCH https://cloud.test/api/cloud/v1/me/profile",
      "PUT https://cloud.test/api/cloud/v1/me/profile/avatar",
      "DELETE https://cloud.test/api/cloud/v1/me/profile/avatar",
      "POST https://cloud.test/api/cloud/v1/me/deletion",
    ]);
    const upload = fetchMock.mock.calls[2]?.[1];
    expect(new Headers(upload?.headers).get("Content-Type")).toBe("image/png");
    expect(new Headers(upload?.headers).get("Authorization")).toBe("Bearer token");
    expect(upload?.body).toBe(image);
    expect(fetchMock.mock.calls[4]?.[1]).toMatchObject({ body: JSON.stringify({ confirmation: "ada@example.com" }) });
  });

  it("records the default worker session interface", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ interfaceMode: "chat" }));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });

    await expect(client.putDefaultInterface({ interfaceMode: "chat" })).resolves.toEqual({ interfaceMode: "chat" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cloud.test/api/cloud/v1/me/default-interface");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "PUT", body: JSON.stringify({ interfaceMode: "chat" }) });
  });

  it("surfaces a refused data retention change as a typed error", async () => {
    const fetchMock = vi
      .fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({ error: "Bad Request", code: "invalid_retention", message: "Choose one of 30, 60, 90, 180 or 365 days.", requestId: "r-1" }, 400))
      .mockResolvedValueOnce(jsonResponse({ error: "Unauthorized", code: "unauthorized", message: "Sign in again.", requestId: "r-2" }, 401));
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock });

    await expect(client.putDataRetention({ retentionDays: 45 })).rejects.toMatchObject({
      name: "CloudApiError", status: 400, code: "invalid_retention",
    });
    await expect(client.getDataRetention()).rejects.toMatchObject({
      name: "CloudApiError", status: 401, code: "unauthorized",
    });
  });

  it("throws a typed error with the standard error envelope", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse(
          {
            error: "Conflict",
            code: "IDEMPOTENCY_CONFLICT",
            message: "That key was used for a different command.",
            requestId: "request-123",
            details: { field: "Idempotency-Key" },
          },
          409,
        ),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    const request = client.sendMessage("tenant", "session", "Hello", {
      idempotencyKey: "message-1",
    });

    const error: unknown = await request.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(CloudApiError);
    expect(error).toMatchObject({
      name: "CloudApiError",
      status: 409,
      code: "IDEMPOTENCY_CONFLICT",
      requestId: "request-123",
      details: { field: "Idempotency-Key" },
    });
  });

  it("passes the replay cursor and page limit", async () => {
    const event: ClientEvent = {
      sessionId: "session",
      sequence: 42,
      type: "chat.assistant_delta",
      payload: {
        turnId: "00000000-0000-0000-0000-000000000001",
        attempt: 1,
        stream: "stdout",
        text: "Hello",
      },
      createdAt: "2026-08-09T00:00:00Z",
    };
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({ events: [event], hasMore: true, nextAfter: 42 }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(
      client.replayEvents("tenant", "session", { after: 41, limit: 25 }),
    ).resolves.toEqual({
      events: [event],
      hasMore: true,
      nextAfter: 42,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/chat-events?after=41&limit=25",
    );
  });

  it("sends idempotency keys on mutating commands", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({
          event: {
            sessionId: "session",
            sequence: 1,
            type: "chat.user_message",
            payload: { text: "Ship it" },
            createdAt: "2026-08-09T00:00:00Z",
          },
        }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.sendMessage("tenant", "session", "Ship it", {
      idempotencyKey: "message-command-1",
    });

    expect(requestHeaders(fetchMock, 0).get("Idempotency-Key")).toBe(
      "message-command-1",
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ text: "Ship it" }),
    });
  });

	it("queues a stored review for delivery to the worker", async () => {
		const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
			jsonResponse({
				event: {
					sessionId: "session",
					sequence: 2,
					type: "chat.user_message",
					payload: { text: "review" },
					createdAt: "2026-09-20T00:00:00Z",
				},
			}),
		);
		const client = createCloudClient({
			baseUrl: "https://cloud.example.com",
			getAccessToken: () => "access-token",
			fetch: fetchMock as typeof fetch,
		});

		await client.sendSessionReviewToWorker("tenant", "session", "run/1", {
			idempotencyKey: "review-command-1",
		});

		expect(requestHeaders(fetchMock, 0).get("Idempotency-Key")).toBe("review-command-1");
		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/reviews/run%2F1/send",
			expect.objectContaining({ method: "POST" }),
		);
	});

  it("sends the selected model, effort, mode, and approval mode with a chat message", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        jsonResponse({
          event: {
            sessionId: "session",
            sequence: 1,
            type: "chat.user_message",
            payload: { text: "Ship it" },
            createdAt: "2026-08-09T00:00:00Z",
          },
        }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.sendMessage(
      "tenant",
      "session",
      {
        text: "Ship it", model: "gpt-5.6-codex", reasoningEffort: "high",
        mode: "standard", approvalMode: "accept-edits",
      },
      { idempotencyKey: "message-command-2" },
    );

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({
        text: "Ship it", model: "gpt-5.6-codex", reasoningEffort: "high",
        mode: "standard", approvalMode: "accept-edits",
      }),
    );
  });

  it("loads chat model choices for a session", async () => {
    const catalog = {
      models: [{
        id: "gpt-5.6-codex",
        displayName: "Codex",
        default: true,
        efforts: ["high"],
        defaultEffort: "high",
      }],
    };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(catalog));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.listChatModels("tenant", "session")).resolves.toEqual(catalog);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/chat-models",
    );
  });

  it("loads the model catalog a new task's agent runs with", async () => {
    const catalog = {
      models: [{ id: "claude-sonnet-test", displayName: "Sonnet", default: true }],
      source: "release" as const,
      cliVersion: "2.1.287",
    };
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse(catalog));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.listUserAgentModels("org/a", "claude-code")).resolves.toEqual(catalog);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/org%2Fa/providers/claude-code/models",
    );
  });

  it("streams replayed SSE events from an explicit cursor", async () => {
    const abort = new AbortController();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'id: 8\nevent: chat.assistant_delta\ndata: {"sessionId":"session","sequence":8,',
          ),
        );
        controller.enqueue(
          encoder.encode(
            '"type":"chat.assistant_delta","payload":{"turnId":"00000000-0000-0000-0000-000000000001","attempt":1,"stream":"stdout","text":"Hi"},"createdAt":"2026-08-09T00:00:00Z"}\n\n',
          ),
        );
        controller.close();
      },
    });
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(body, { status: 200 }),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    const events: ClientEvent[] = [];
    for await (const event of client.streamEvents("tenant", "session", {
      after: 7,
      signal: abort.signal,
    })) {
      events.push(event);
      abort.abort();
    }

    expect(events).toEqual([
      expect.objectContaining({
        sequence: 8,
        type: "chat.assistant_delta",
        payload: {
          turnId: "00000000-0000-0000-0000-000000000001",
          attempt: 1,
          stream: "stdout",
          text: "Hi",
        },
      }),
    ]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/events?after=7",
    );
    expect(requestHeaders(fetchMock, 0).get("Accept")).toBe(
      "text/event-stream",
    );
  });

  it("reconnects event streams from the greatest consumed sequence", async () => {
    const abort = new AbortController();
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        sseResponse({
          sessionId: "session",
          sequence: 8,
          type: "chat.assistant_delta",
          payload: {
            turnId: "00000000-0000-0000-0000-000000000001",
            attempt: 1,
            stream: "stdout",
            text: "Hi",
          },
          createdAt: "2026-08-09T00:00:00Z",
        }),
      )
      .mockResolvedValueOnce(
        sseResponse(
          {
            sessionId: "session",
            sequence: 8,
            type: "chat.assistant_delta",
            payload: {
              turnId: "00000000-0000-0000-0000-000000000001",
              attempt: 1,
              stream: "stdout",
              text: "duplicate",
            },
            createdAt: "2026-08-09T00:00:00Z",
          },
          {
            sessionId: "session",
            sequence: 9,
            type: "chat.turn_completed",
            payload: {
              turnId: "00000000-0000-0000-0000-000000000001",
              attempt: 1,
            },
            createdAt: "2026-08-09T00:00:01Z",
          },
        ),
      );
    const getAccessToken = vi
      .fn<() => string>()
      .mockReturnValueOnce("first-token")
      .mockReturnValueOnce("second-token");
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken,
      fetch: fetchMock as typeof fetch,
    });

    const sequences: number[] = [];
    for await (const event of client.streamEvents("tenant", "session", {
      after: 7,
      signal: abort.signal,
    })) {
      sequences.push(event.sequence);
      if (event.sequence === 9) abort.abort();
    }

    expect(sequences).toEqual([8, 9]);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/events?after=7",
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/events?after=8",
    ]);
    expect(requestHeaders(fetchMock, 0).get("Authorization")).toBe(
      "Bearer first-token",
    );
    expect(requestHeaders(fetchMock, 1).get("Authorization")).toBe(
      "Bearer second-token",
    );
  });

  it("does not reconnect event streams after non-retryable client errors", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(
        {
          error: "unauthorized",
          code: "unauthorized",
          message: "Sign in again.",
          requestId: "request-1",
        },
        401,
      ),
    );
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "expired-token",
      fetch: fetchMock as typeof fetch,
    });

    const stream = client.streamEvents("tenant", "session");
    await expect(stream.next()).rejects.toMatchObject({
      status: 401,
      code: "unauthorized",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("durably requests turn cancellation with an idempotency key", async () => {
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => jsonResponse({ turn: { id: "turn-1" } }, 202));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.cancelTurn("tenant", "session", "turn one", {
      idempotencyKey: "cancel-turn-1",
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/turns/turn%20one/cancel",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(requestHeaders(fetchMock, 0).get("Idempotency-Key")).toBe(
      "cancel-turn-1",
    );
  });

  it("steers an active turn through the public client", async () => {
    const event = {
      sessionId: "session", sequence: 2, type: "chat.turn_steered",
      payload: { text: "Use the existing parser" }, createdAt: "2026-08-09T00:00:00Z",
    };
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => jsonResponse({ event }, 202));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.steerTurn("tenant", "session", "turn one", "Use the existing parser", {
      idempotencyKey: "steer-one",
    })).resolves.toEqual({ event });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/turns/turn%20one/steer",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ text: "Use the existing parser" }));
    expect(requestHeaders(fetchMock, 0).get("Idempotency-Key")).toBe("steer-one");
  });

  it("sends a steer's mentions as typed tokens", async () => {
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => jsonResponse({ event: {} }, 202));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.steerTurn("tenant", "session", "turn", {
      text: "@Priya Shah check the backoff",
      mentions: [
        { kind: "person", userId: "00000000-0000-4000-8000-000000000001" },
        { kind: "team", teamId: "00000000-0000-4000-8000-000000000002" },
      ],
    }, { idempotencyKey: "steer-two" });

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({
      text: "@Priya Shah check the backoff",
      mentions: [
        { kind: "person", userId: "00000000-0000-4000-8000-000000000001" },
        { kind: "team", teamId: "00000000-0000-4000-8000-000000000002" },
      ],
    }));
  });

  it("edits a queued message through the public client", async () => {
    const event = {
      sessionId: "session", sequence: 3, type: "chat.user_message_edited",
      payload: { turnId: "turn", messageSequence: 2, text: "Use the new parser" }, createdAt: "2026-11-12T00:00:00Z",
    };
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => jsonResponse({ event }, 200));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.editQueuedMessage("tenant", "session", "turn one", {
      text: "Use the new parser", attachmentIds: ["file"],
    })).resolves.toEqual({ event });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/turns/turn%20one/edit",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ text: "Use the new parser", attachmentIds: ["file"] }));
  });

  it("steers a queued message through the public client", async () => {
    const event = {
      sessionId: "session", sequence: 9, type: "chat.turn_steer_requested", createdAt: "2026-11-13T00:00:00Z",
      payload: { turnId: "running", text: "report progress", clientMessageId: "steer-key", queuedTurnId: "turn one" },
    };
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => jsonResponse({ event }, 202));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.steerQueuedMessage("tenant", "session", "turn one", { idempotencyKey: "steer-key", composerEpoch: 3 }))
      .resolves.toEqual({ event });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/turns/turn%20one/steer-queued",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ composerEpoch: 3 }));
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("Idempotency-Key")).toBe("steer-key");
  });

  it("deletes a queued message through the public client", async () => {
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => jsonResponse({ ok: true }, 202));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.deleteQueuedMessage("tenant", "session", "turn one")).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/turns/turn%20one/delete",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it("submits an approval decision through the public client", async () => {
    const fetchMock = vi.fn<
      (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
    >(async () => jsonResponse({ ok: true }, 202));
    const client = createCloudClient({
      baseUrl: "https://cloud.example.com",
      getAccessToken: () => "access-token",
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.decideChatApproval("tenant", "session", "request one", "approve"))
      .resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://cloud.example.com/api/cloud/v1/orgs/tenant/sessions/session/approvals/request%20one/decide",
    );
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ decisionId: "approve" }));
  });

  it("routes service keys to the organization's key resources", async () => {
    const key = { id: "key 1", name: "ci", level: "operate", last4: "abcd", createdBy: "user", createdAt: "2026-12-05T00:00:00Z", expiresAt: "2027-03-05T00:00:00Z" };
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (_input, init) => {
      if (init?.method === "DELETE" || init?.method === "PUT") return new Response(null, { status: 204 });
      return jsonResponse({ keys: [key], key, secret: "aok_secret" });
    });
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock as typeof fetch });
    const base = "https://cloud.test/api/cloud/v1/orgs/org%2F1/service-keys";

    await expect(client.listServiceKeys("org/1")).resolves.toMatchObject({ keys: [key] });
    await expect(client.createServiceKey("org/1", { name: "ci", level: "read" })).resolves.toMatchObject({ key, secret: "aok_secret" });
    await expect(client.setServiceKeyComputers("org/1", "key 1", { computerIds: ["h_air"] })).resolves.toBeUndefined();
    await expect(client.revokeServiceKey("org/1", "key 1")).resolves.toBeUndefined();

    const calls = fetchMock.mock.calls.map(([input, init]) => [String(input), init?.method ?? "GET", init?.body ?? null]);
    expect(calls).toEqual([
      [base, "GET", null],
      [base, "POST", JSON.stringify({ name: "ci", level: "read" })],
      [`${base}/key%201/computers`, "PUT", JSON.stringify({ computerIds: ["h_air"] })],
      [`${base}/key%201`, "DELETE", null],
    ]);
  });

  it("routes Cloud goals to the organization's goal resources", async () => {
    const goal = { id: "goal 1" };
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (_input, init) => {
      if (init?.method === "DELETE" && !String(_input).includes("/steps/")) return new Response(null, { status: 204 });
      return jsonResponse({ goals: [goal], goal });
    });
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock as typeof fetch });
    const base = "https://cloud.test/api/cloud/v1/orgs/org%2F1/goals";

    await expect(client.listGoals("org/1", { projectId: "project" })).resolves.toMatchObject({ goals: [goal] });
    await expect(client.getGoal("org/1", "goal 1")).resolves.toMatchObject({ goal });
    await client.createGoal("org/1", { projectId: "project", objective: "Add dark mode" });
    await client.updateGoal("org/1", "goal 1", { pauseOnFailure: true });
    await client.goalAction("org/1", "goal 1", "start");
    await client.setGoalPlan("org/1", "goal 1", { steps: [{ key: "tokens", title: "Theme tokens" }] });
    await client.addGoalStep("org/1", "goal 1", { title: "Docs" });
    await client.updateGoalStep("org/1", "goal 1", "docs", { resolution: "done" });
    await client.retryGoalStep("org/1", "goal 1", "docs");
    await client.deleteGoalStep("org/1", "goal 1", "docs");
    await expect(client.deleteGoal("org/1", "goal 1")).resolves.toBeUndefined();

    const calls = fetchMock.mock.calls.map(([input, init]) => [String(input), init?.method ?? "GET"]);
    expect(calls).toEqual([
      [`${base}?projectId=project`, "GET"],
      [`${base}/goal%201`, "GET"],
      [base, "POST"],
      [`${base}/goal%201`, "PATCH"],
      [`${base}/goal%201/start`, "POST"],
      [`${base}/goal%201/plan`, "PUT"],
      [`${base}/goal%201/steps`, "POST"],
      [`${base}/goal%201/steps/docs`, "PATCH"],
      [`${base}/goal%201/steps/docs/retry`, "POST"],
      [`${base}/goal%201/steps/docs`, "DELETE"],
      [`${base}/goal%201`, "DELETE"],
    ]);
  });

  it.each(["codex", "agy"] as const)("routes %s Cloud automations to the organization's automation resources", async (harness) => {
    const automation = { id: "auto 1" };
    const run = { id: "run", automationId: "auto 1", status: "pending" };
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
      if (init?.method === "DELETE" && String(input).endsWith("/automations/auto%201")) return new Response(null, { status: 204 });
      return jsonResponse({ items: [], page: { hasMore: false }, automation, run, subscribed: init?.method === "PUT" });
    });
    const client = createCloudClient({ baseUrl: "https://cloud.test", getAccessToken: () => "token", fetch: fetchMock as typeof fetch });
    const base = "https://cloud.test/api/cloud/v1/orgs/org%2F1/automations";

    await client.listAutomations("org/1", { projectId: "project", limit: 100, cursor: "next" });
    await expect(client.getAutomation("org/1", "auto 1")).resolves.toMatchObject({ automation });
    await client.createAutomation("org/1", {
      projectId: "project", displayName: "Nightly debt", prompt: "List debt.", harness,
      rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0", timezone: "Asia/Kolkata",
      mode: "trusted", maxRuntimeMinutes: 60, deleteSessionOnComplete: false, enabled: true,
    });
    await client.updateAutomation("org/1", "auto 1", { enabled: false });
    await expect(client.deleteAutomation("org/1", "auto 1")).resolves.toBeUndefined();
    await client.listAutomationRuns("org/1", "auto 1", { limit: 20 });
    await expect(client.runAutomationNow("org/1", "auto 1", { idempotencyKey: "run-now-1" })).resolves.toMatchObject({ run });
    await expect(client.setAutomationSubscription("org/1", "auto 1", true)).resolves.toMatchObject({ subscribed: true });
    await client.setAutomationSubscription("org/1", "auto 1", false);

    const calls = fetchMock.mock.calls.map(([input, init]) => [String(input), init?.method ?? "GET"]);
    expect(calls).toEqual([
      [`${base}?cursor=next&limit=100&projectId=project`, "GET"],
      [`${base}/auto%201`, "GET"],
      [base, "POST"],
      [`${base}/auto%201`, "PATCH"],
      [`${base}/auto%201`, "DELETE"],
      [`${base}/auto%201/runs?limit=20`, "GET"],
      [`${base}/auto%201/runs`, "POST"],
      [`${base}/auto%201/subscription`, "PUT"],
      [`${base}/auto%201/subscription`, "DELETE"],
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toMatchObject({ harness, timezone: "Asia/Kolkata" });
    expect(fetchMock.mock.calls[3]?.[1]?.body).toBe(JSON.stringify({ enabled: false }));
    expect(new Headers(fetchMock.mock.calls[6]?.[1]?.headers).get("Idempotency-Key")).toBe("run-now-1");
  });
});

describe("WorkerClient", () => {
  it("matches the worker lifecycle, execution, orchestration, and transport routes", async () => {
    const turn = {
      id: "1933df78-7495-492a-bfde-31448c448e12",
      prompt: "fix auth",
      mode: "standard",
      deniedCommands: [],
      harness: "claude-code",
      attempt: 2,
      cancelRequested: false,
    };
    const transport = {
      id: "3d75e11c-c450-4d7e-8daf-ab2af9087c8f",
      kind: "workspace.read",
      attempt: 2,
      payload: { path: "README.md" },
    };
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        jsonResponse({
          workerToken: "[redacted-bootstrap-token]",
          workerId: "session:4",
          epoch: 4,
          expiresIn: 900,
          sessionId: "678ae2c1-d9d3-4f87-be65-338818505299",
          launch: {
            sessionId: "678ae2c1-d9d3-4f87-be65-338818505299",
            projectId: "fb351a69-df93-40ab-8982-bd5ea3a231eb",
            kind: "worker",
            harness: "claude-code",
            displayName: "Auth",
            branch: "feat/auth",
            repositoryUrl: "https://github.com/acme/api",
            defaultBranch: "main",
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          ok: true,
          workerToken: "[redacted-renewed-token]",
          expiresIn: 900,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true }, 202))
      .mockResolvedValueOnce(jsonResponse({ turn }))
      .mockResolvedValueOnce(jsonResponse({ requested: false }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, alreadyFinished: false }))
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, alreadyFinished: false }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          provider: "claude-code",
          credentialType: "api_key",
          secret: "[redacted-agent-secret]",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          cloneUrl: "https://github.com/acme/api.git",
          token: "[redacted-checkout-token]",
          expiresAt: "2026-08-12T12:00:00Z",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ items: [], page: { hasMore: false } }))
      .mockResolvedValueOnce(jsonResponse({ session: { id: "child" } }, 201))
      .mockResolvedValueOnce(jsonResponse({ event: { sequence: 1 } }, 202))
      .mockResolvedValueOnce(
        jsonResponse(
          { session: { id: "child", desiredState: "deleted" } },
          202,
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ request: transport }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ terminalId: "agent-terminal" }))
      .mockResolvedValueOnce(jsonResponse({ sequence: 7 }, 202))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const client = createWorkerClient({
      baseUrl: "https://cloud.example.com",
      getWorkerToken: () => "worker-token",
      fetch: fetchMock as typeof fetch,
    });

    await client.bootstrap({
      bootstrapToken: "[redacted-one-time-ticket]",
      version: "0.1.0",
      capabilities: ["worker.turns"],
    });
    await client.heartbeat({
      version: "0.1.0",
      capabilities: ["worker.turns"],
    });
    await client.publishEvent({
      type: "chat.assistant_delta",
      payload: {
        turnId: turn.id,
        attempt: turn.attempt,
        stream: "stdout",
        text: "done",
      },
    });
    await expect(client.claimTurn()).resolves.toEqual(turn);
    await client.getTurnCancellation(turn.id, turn.attempt);
    await client.completeTurn(turn.id, { attempt: turn.attempt });
    await client.failTurn(turn.id, {
      attempt: turn.attempt,
      error: "harness exited",
    });
    await client.getCredential();
    await client.createCheckoutGrant();
    await client.listChildren({ cursor: "next page", limit: 25 });
    await client.createChild(
      { harness: "codex", displayName: "Child", prompt: "inspect auth" },
      { idempotencyKey: "child-1" },
    );
    await client.sendChildMessage("child one", "Report status", {
      idempotencyKey: "message-1",
    });
    await client.deleteChild("child one");
    await expect(client.claimTransport()).resolves.toEqual(transport);
    await client.completeTransport(transport.id, {
      attempt: transport.attempt,
      response: { path: "README.md", content: "# API", size: 5 },
    });
    await client.failTransport("request one", {
      attempt: 3,
      code: "WORKER_OPERATION_FAILED",
      message: "Operation failed.",
    });
    await expect(client.ensureAgentTerminal()).resolves.toEqual({
      terminalId: "agent-terminal",
    });
    await client.publishTerminalOutput("terminal one", { data: "b2sK" });
    await client.publishTerminalExit("terminal one", { exitCode: 0 });

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      "https://cloud.example.com/api/cloud/v1/worker/bootstrap",
      "https://cloud.example.com/api/cloud/v1/worker/heartbeat",
      "https://cloud.example.com/api/cloud/v1/worker/events",
      "https://cloud.example.com/api/cloud/v1/worker/turns/claim",
      `https://cloud.example.com/api/cloud/v1/worker/turns/${turn.id}/cancellation?attempt=2`,
      `https://cloud.example.com/api/cloud/v1/worker/turns/${turn.id}/complete`,
      `https://cloud.example.com/api/cloud/v1/worker/turns/${turn.id}/fail`,
      "https://cloud.example.com/api/cloud/v1/worker/credential",
      "https://cloud.example.com/api/cloud/v1/worker/checkout-grant",
      "https://cloud.example.com/api/cloud/v1/worker/children?cursor=next+page&limit=25",
      "https://cloud.example.com/api/cloud/v1/worker/children",
      "https://cloud.example.com/api/cloud/v1/worker/children/child%20one/messages",
      "https://cloud.example.com/api/cloud/v1/worker/children/child%20one",
      "https://cloud.example.com/api/cloud/v1/worker/transport/claim",
      `https://cloud.example.com/api/cloud/v1/worker/transport/${transport.id}/complete`,
      "https://cloud.example.com/api/cloud/v1/worker/transport/request%20one/fail",
      "https://cloud.example.com/api/cloud/v1/worker/terminals/agent",
      "https://cloud.example.com/api/cloud/v1/worker/terminals/terminal%20one/output",
      "https://cloud.example.com/api/cloud/v1/worker/terminals/terminal%20one/exit",
    ]);
    expect(requestHeaders(fetchMock, 0).has("Authorization")).toBe(false);
    for (let index = 1; index < fetchMock.mock.calls.length; index += 1) {
      expect(requestHeaders(fetchMock, index).get("Authorization")).toBe(
        "Worker worker-token",
      );
    }
    expect(fetchMock.mock.calls[0]?.[1]?.cache).toBe("no-store");
    expect(fetchMock.mock.calls[1]?.[1]?.cache).toBe("no-store");
    expect(fetchMock.mock.calls[7]?.[1]?.cache).toBe("no-store");
    expect(fetchMock.mock.calls[8]?.[1]?.cache).toBe("no-store");
    expect(requestHeaders(fetchMock, 10).get("Idempotency-Key")).toBe("child-1");
    expect(requestHeaders(fetchMock, 11).get("Idempotency-Key")).toBe(
      "message-1",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[5]?.[1]?.body))).toEqual({
      attempt: 2,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[14]?.[1]?.body))).toEqual({
      attempt: 2,
      response: { path: "README.md", content: "# API", size: 5 },
    });
    expect(JSON.parse(String(fetchMock.mock.calls[15]?.[1]?.body))).toEqual({
      attempt: 3,
      code: "WORKER_OPERATION_FAILED",
      message: "Operation failed.",
    });
  });

  it("unwraps empty claims from HTTP 200 response bodies", async () => {
    const client = createWorkerClient({
      baseUrl: "https://cloud.example.com",
      getWorkerToken: () => "worker-token",
      fetch: vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ turn: null }))
        .mockResolvedValueOnce(
          jsonResponse({ request: null }),
        ) as typeof fetch,
    });

    await expect(client.claimTurn()).resolves.toBeNull();
    await expect(client.claimTransport()).resolves.toBeNull();
  });
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(...events: ClientEvent[]): Response {
  return new Response(
    events
      .map(
        (event) =>
          `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    },
  );
}

function requestHeaders(
  fetchMock: ReturnType<typeof vi.fn>,
  call: number,
): Headers {
  return new Headers((fetchMock.mock.calls[call]?.[1] as RequestInit).headers);
}
