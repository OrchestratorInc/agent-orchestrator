import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { isCloudSignInConfigured } from "./cloud-session";

describe("isCloudSignInConfigured", () => {
  it("is configured by default via the baked WorkOS client id", () => {
    // The client id ships as a baked default, so with no explicit argument
    // sign-in is always configured; the cloud offering toggle is the real gate.
    expect(isCloudSignInConfigured(undefined)).toBe(true);
  });

  it("treats an explicitly blank client ID as not configured", () => {
    expect(isCloudSignInConfigured("   ")).toBe(false);
  });

  it("shows Cloud sign-in when the WorkOS client ID is configured", () => {
    expect(isCloudSignInConfigured("client_123")).toBe(true);
  });
});

describe("useCloudSession", () => {
  it("starts a later consumer from the last resolved session instead of loading", async () => {
    vi.resetModules();
    const account = { authProvider: "workos", user: { id: "user-1" } };
    vi.doMock("./bridge", () => ({
      aoBridge: {
        cloud: {
          getSession: () => Promise.resolve(account),
          onSessionChanged: () => () => undefined,
          signIn: () => undefined,
          signOut: () => Promise.resolve(),
        },
      },
    }));
    const { useCloudSession } = await import("./cloud-session");
    const first = renderHook(() => useCloudSession());
    expect(first.result.current.status).toBe("loading");
    await waitFor(() => expect(first.result.current.status).toBe("authenticated"));

    // A view opened afterwards (a new session's screen) must not read as
    // signed out while its own bridge round trip runs.
    const second = renderHook(() => useCloudSession());
    expect(second.result.current.status).toBe("authenticated");
    expect(second.result.current.session).toEqual(account);
    vi.doUnmock("./bridge");
  });

  it("shares one bridge read and one change listener across every consumer", async () => {
    vi.resetModules();
    const account = { authProvider: "workos", user: { id: "user-1" } };
    const getSession = vi.fn(() => Promise.resolve({ ...account }));
    const changeListeners = new Set<(s: unknown) => void>();
    const onSessionChanged = vi.fn((listener: (s: unknown) => void) => {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    });
    vi.doMock("./bridge", () => ({
      aoBridge: { cloud: { getSession, onSessionChanged, signIn: () => undefined, signOut: () => Promise.resolve() } },
    }));
    const { useCloudSession } = await import("./cloud-session");
    // A page of artifact cards mounts together.
    const cards = Array.from({ length: 50 }, () => renderHook(() => useCloudSession()));
    await waitFor(() => expect(cards[0].result.current.status).toBe("authenticated"));
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(onSessionChanged).toHaveBeenCalledTimes(1);

    // Main re-sending the same user (a token refresh) re-renders no card.
    const before = cards[0].result.current.session;
    changeListeners.forEach((listener) => listener({ ...account }));
    expect(cards[0].result.current.session).toBe(before);

    // Signing out reaches every card through the one listener.
    changeListeners.forEach((listener) => listener(null));
    await waitFor(() => expect(cards[49].result.current.status).toBe("unauthenticated"));
    cards.forEach((card) => card.unmount());
    expect(changeListeners.size).toBe(0);
    vi.doUnmock("./bridge");
  });

  it("keeps the account shown when main answers that Sign out kept another sign-in", async () => {
    vi.resetModules();
    const account = { authProvider: "workos", user: { id: "user-1" } };
    let push: (session: unknown) => void = () => undefined;
    let savedDuringSignOut: string | null = "not read";
    const signOut = vi.fn().mockResolvedValueOnce(false);
    vi.doMock("./bridge", () => ({
      aoBridge: { cloud: { getSession: () => Promise.resolve({ ...account }), onSessionChanged: (listener: (session: unknown) => void) => { push = listener; return () => undefined; }, signIn: () => undefined, signOut } },
    }));
    const { useCloudSession } = await import("./cloud-session");
    const { writeSidebarSnapshot } = await import("./sidebar-snapshot");
    const card = renderHook(() => useCloudSession());
    await waitFor(() => expect(card.result.current.status).toBe("authenticated"));
    await act(() => card.result.current.signOut());
    expect(card.result.current.status).toBe("authenticated");
    localStorage.setItem("ao.sidebar.saved:account", "{}");
    signOut.mockImplementationOnce(async () => {
      // A token refresh sends the same account again meanwhile.
      push({ ...account });
      writeSidebarSnapshot("account", { workspaces: [], remoteWorkspaces: [], hosts: [] });
      savedDuringSignOut = localStorage.getItem("ao.sidebar.saved:account");
      push(null);
      return true;
    });
    await act(() => card.result.current.signOut());
    expect(card.result.current.status).toBe("unauthenticated");
    // Gone before main signs out, so a close right after leaves nothing on disk.
    expect(savedDuringSignOut).toBeNull();
    card.unmount();
    vi.doUnmock("./bridge");
  });

  it.each(["signOut", "signOutAccount"] as const)("keeps a newer sign-in when %s finishes late", async (action) => {
    vi.resetModules();
    const account = { authProvider: "workos", user: { id: "first" } };
    const next = { ...account, user: { id: "second" } };
    const done = Promise.withResolvers<boolean>();
    let changed!: (s: unknown) => void;
    vi.doMock("./bridge", () => ({
      aoBridge: { cloud: {
        getSession: async () => account,
        onSessionChanged: (listener: typeof changed) => { changed = listener; return () => undefined; },
        signOut: () => done.promise,
      } },
    }));
    const { useCloudSession } = await import("./cloud-session");
    const view = renderHook(() => useCloudSession());
    await waitFor(() => expect(view.result.current.session).toEqual(account));
    const signingOut = view.result.current[action]("first");
    await act(async () => {
      changed(null);
      changed(next);
      done.resolve(true);
      await signingOut;
    });
    expect(view.result.current.session).toEqual(next);
    view.unmount();
    vi.doUnmock("./bridge");
  });

  it("drops a read that finishes after a newer session change", async () => {
    vi.resetModules();
    const account = { authProvider: "workos", user: { id: "user-1" } };
    let answer!: (s: unknown) => void;
    const getSession = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    const changeListeners = new Set<(s: unknown) => void>();
    vi.doMock("./bridge", () => ({
      aoBridge: {
        cloud: {
          getSession,
          onSessionChanged: (listener: (s: unknown) => void) => {
            changeListeners.add(listener);
            return () => changeListeners.delete(listener);
          },
          signIn: () => undefined,
          signOut: () => Promise.resolve(),
        },
      },
    }));
    const { useCloudSession } = await import("./cloud-session");
    const card = renderHook(() => useCloudSession());
    expect(getSession).toHaveBeenCalledTimes(1);
    // Main signs the user out while the read is still on its way back.
    act(() => changeListeners.forEach((listener) => listener(null)));
    expect(card.result.current.status).toBe("unauthenticated");
    await act(async () => answer({ ...account }));
    expect(card.result.current.status).toBe("unauthenticated");
    expect(card.result.current.session).toBeNull();
    card.unmount();
    vi.doUnmock("./bridge");
  });

  it("does not show signed out when main cannot read the saved login, and reads it again", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const account = { authProvider: "workos", user: { id: "user-1" } };
      const getSession = vi.fn()
        .mockRejectedValueOnce(new Error("The saved Orchestrator Cloud login could not be read (EMFILE)."))
        .mockResolvedValueOnce(account)
        .mockRejectedValueOnce(new Error("The saved Orchestrator Cloud login could not be read (EMFILE)."));
      vi.doMock("./bridge", () => ({
        aoBridge: {
          cloud: { getSession, onSessionChanged: () => () => undefined, signIn: () => undefined, signOut: () => Promise.resolve() },
        },
      }));
      const { useCloudSession } = await import("./cloud-session");
      const first = renderHook(() => useCloudSession());
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(first.result.current.status).toBe("loading");
      expect(getSession).toHaveBeenCalledTimes(1);

      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(getSession).toHaveBeenCalledTimes(2);
      expect(first.result.current.status).toBe("authenticated");

      // A later view's read fails too: the account stays shown.
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      const second = renderHook(() => useCloudSession());
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(getSession).toHaveBeenCalledTimes(3);
      expect(second.result.current.status).toBe("authenticated");
      expect(first.result.current.session).toEqual(account);
      first.unmount();
      second.unmount();
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./bridge");
    }
  });

  it("shows signed out after reads keep failing, and the account once a read succeeds", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const account = { authProvider: "workos", user: { id: "user-1" } };
      const unreadable = new Error("The saved Orchestrator Cloud login could not be read (EACCES).");
      const getSession = vi.fn()
        .mockRejectedValueOnce(unreadable)
        .mockRejectedValueOnce(unreadable)
        .mockRejectedValueOnce(unreadable)
        .mockResolvedValueOnce(account);
      vi.doMock("./bridge", () => ({
        aoBridge: {
          cloud: { getSession, onSessionChanged: () => () => undefined, signIn: () => undefined, signOut: () => Promise.resolve() },
        },
      }));
      const { useCloudSession } = await import("./cloud-session");
      const view = renderHook(() => useCloudSession());
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(view.result.current.status).toBe("loading");

      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(getSession).toHaveBeenCalledTimes(3);
      expect(view.result.current.status).toBe("unauthenticated");

      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(getSession).toHaveBeenCalledTimes(4);
      expect(view.result.current.status).toBe("authenticated");
      expect(view.result.current.session).toEqual(account);
      view.unmount();
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./bridge");
    }
  });

  it("reads again when a view mounts after every view left while reads were failing", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const account = { authProvider: "workos", user: { id: "user-1" } };
      const unreadable = new Error("The saved Orchestrator Cloud login could not be read (EACCES).");
      const getSession = vi.fn()
        .mockRejectedValueOnce(unreadable)
        .mockRejectedValueOnce(unreadable)
        .mockRejectedValueOnce(unreadable)
        .mockResolvedValueOnce(account);
      vi.doMock("./bridge", () => ({
        aoBridge: {
          cloud: { getSession, onSessionChanged: () => () => undefined, signIn: () => undefined, signOut: () => Promise.resolve() },
        },
      }));
      const { useCloudSession } = await import("./cloud-session");
      const view = renderHook(() => useCloudSession());
      // Failed reads at 0, 1 and 3 seconds; the third shows signed out.
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(getSession).toHaveBeenCalledTimes(3);
      expect(view.result.current.status).toBe("unauthenticated");

      // Every view leaves, so the retry at 7 seconds finds no reader.
      view.unmount();
      await act(() => vi.advanceTimersByTimeAsync(4_000));
      expect(getSession).toHaveBeenCalledTimes(3);

      // A view mounting within the reuse window still reads, and recovers.
      await act(() => vi.advanceTimersByTimeAsync(500));
      const remounted = renderHook(() => useCloudSession());
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(getSession).toHaveBeenCalledTimes(4);
      expect(remounted.result.current.status).toBe("authenticated");
      remounted.unmount();
    } finally {
      vi.useRealTimers();
      vi.doUnmock("./bridge");
    }
  });
});
