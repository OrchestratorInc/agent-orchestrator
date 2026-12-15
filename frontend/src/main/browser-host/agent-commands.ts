import { randomUUID } from "node:crypto";
import type { NativeImage } from "electron";
import { describePanelApprovalTarget } from "../browser-approval-panel";
import { runAppHighlight } from "./app-highlight";
import {
  APPROVAL_DISARM_PRESS_SCRIPT,
  APPROVAL_FOCUS_SCRIPT,
  approvalArmPressScript,
} from "../../shared/browser-approval-describe";
import {
  sanitizeBrowserTitle,
  sanitizeBrowserURL,
} from "../../shared/browser-sanitize";
import { matchInstruction, type ActCandidate } from "../browser-act-matcher";
import type { AgentBrowserTargetProvider } from "../agent-browser-cdp-bridge";
import {
  ACT_VERBS,
  APPROVAL_BOUND_ACTIONS,
  APPROVAL_CAPTURE_TIMEOUT_MS,
  APPROVAL_DESCRIBE_WORLD_ID,
  MAX_SCREENSHOT_BYTES,
  type BrowserDevToolsInput,
  type BrowserEntry,
  type BrowserSessionEntry,
  type BrowserTabsState,
  type BrowserViewHostOptions,
} from "./types";
import {
  agentActionTarget,
  agentEntry,
  agentNavState,
  agentTabResult,
  agentTabsResult,
  agentTargetId,
  agentURLResult,
  bindAgentTarget,
  browserError,
  browserSignalMessages,
  isAgentBrowserCommandFailure,
  isAgentBrowserTimeout,
  isStaleReferenceError,
  networkDurationArg,
  normalizeAgentBrowserURL,
  normalizeNativeMessages,
  numberArg,
  parseApprovalBinding,
  parseSnapshotDelta,
  pushNavState,
  readNavState,
  shellContents,
  stringArg,
  throwIfAborted,
} from "./utils";
import {
  clearNetworkCapture,
  ensureDebugger,
  networkCaptureResult,
  networkCaptureStatus,
  networkEntryFor,
  startNetworkCapture,
  stopNetworkCapture,
} from "./network-capture";
import {
  actionFacts,
  actionPostcondition,
  actionPostconditionSatisfiedBeforeDispatch,
  observeActionPostcondition,
} from "./postconditions";
import {
  assertPanelPainted,
  emulateAgentFocus,
  unhighlightEntry,
  vaultCdp,
  vaultDocumentKey,
} from "./webcontents-wiring";

export type AgentCommandContext = {
  options: BrowserViewHostOptions;
  sessionTeardowns: Map<string, number>;
  viewIdsBySessionId: Map<string, string>;
  getSession: (viewId: string) => BrowserSessionEntry | undefined;
  destroySession: (viewId: string, closeRuntime?: boolean) => void;
  teardownRetainedSession: (session: BrowserSessionEntry) => void;
  resolveProjectTemporary: (sessionId: string) => Promise<void>;
  agentProfileResult: (sessionId: string) => Record<string, unknown>;
  ensureSessionReady: (
    sessionId: string,
    rendererId?: number,
    isUnavailable?: () => boolean,
    createInitialTab?: boolean,
    signal?: AbortSignal,
  ) => Promise<BrowserSessionEntry>;
  setAgentBrowserActivity: (
    session: BrowserSessionEntry,
    action: string,
    active: boolean,
    commandId: string,
    phase: "started" | "finished",
  ) => void;
  openUserTab: (session: BrowserSessionEntry, url?: string) => Promise<BrowserTabsState>;
  openTab: (
    session: BrowserSessionEntry,
    url: string | undefined,
    activate: boolean,
    reason?: "opened" | "popup",
  ) => Promise<BrowserEntry>;
  queueNativeOperation: <T>(
    session: BrowserSessionEntry,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  ensureNativeActiveTab: (
    session: BrowserSessionEntry,
    signal?: AbortSignal,
    tabCommand?: boolean,
  ) => Promise<void>;
  keepAgentTabPainted: (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ) => Promise<void>;
  agentBrowserTargets: (session: BrowserSessionEntry) => AgentBrowserTargetProvider;
  devtoolsAction: (
    session: BrowserSessionEntry,
    operation: BrowserDevToolsInput["operation"],
  ) => Promise<unknown>;
  captureScreenshotFallback: (
    entry: BrowserEntry,
    signal?: AbortSignal,
  ) => Promise<NativeImage>;
  syncBackgroundThrottling: (session: BrowserSessionEntry) => void;
};

export function createAgentCommandExecutor(ctx: AgentCommandContext) {
  const {
    options,
    sessionTeardowns,
    viewIdsBySessionId,
    getSession,
    destroySession,
    teardownRetainedSession,
    resolveProjectTemporary,
    agentProfileResult,
    ensureSessionReady,
    setAgentBrowserActivity,
    openUserTab,
    openTab,
    queueNativeOperation,
    ensureNativeActiveTab,
    keepAgentTabPainted,
    agentBrowserTargets,
    devtoolsAction,
    captureScreenshotFallback,
    syncBackgroundThrottling,
  } = ctx;

  return async (
    sessionId: string,
    action: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<unknown> => {
  throwIfAborted(signal);
  if (!sessionId.trim())
    throw browserError("INVALID_ARGUMENT", "sessionId is required");
  if (action === "__destroy-session") {
    sessionTeardowns.set(sessionId, (sessionTeardowns.get(sessionId) ?? 0) + 1);
    const viewId = viewIdsBySessionId.get(sessionId);
    const session = viewId ? getSession(viewId) : undefined;
    const retain = Boolean(
      args.force !== true &&
      viewId &&
      session?.visible &&
      session.profileId !== null &&
      [...session.tabs.values()].some((entry) => entry.agentTab === undefined),
    );
    const closeRuntime = options.agentBrowserRuntime?.closeSession(sessionId);
    if (retain && session) {
      teardownRetainedSession(session);
      await closeRuntime;
      if (getSession(viewId!) === session) {
        session.nativeActiveTabId = undefined;
        session.snapshotDeltaBaseline = undefined;
      }
      return { destroyed: false };
    }
    if (viewId) destroySession(viewId, false);
    else options.credentialFiller?.forget(sessionId);
    await closeRuntime;
    return { destroyed: Boolean(viewId) };
  }
  if (action === "profile") {
    await resolveProjectTemporary(sessionId);
    return agentProfileResult(sessionId);
  }
  // Outlines part of the app window itself, never a page, so it needs no
  // browser session.
  if (action === "app-highlight") return runAppHighlight(shellContents(options), sessionId, args);
  const session = await ensureSessionReady(sessionId, undefined, undefined, true, signal);
  if (session.profileSwitching) {
    throw browserError(
      "BROWSER_PROFILE_SWITCHING",
      "Browser profile switching is in progress",
    );
  }
  if (session.hostId) await options.routeBrowserPartition?.(session.profilePartition, session.hostId);
  let rawArgv: string[] | undefined;
  if (action === "__raw-args") {
    const argv = args.argv;
    if (!Array.isArray(argv) || !argv.every((arg) => typeof arg === "string"))
      throw browserError("INVALID_ARGUMENT", "argv must be a list of strings");
    if (!options.agentBrowserRuntime)
      throw browserError("BROWSER_AUTOMATION_UNAVAILABLE", "Browser automation runtime is unavailable");
    rawArgv = argv;
  }
  const activity = rawArgv?.[0] ?? action;
  if (!session.tabs.size && action === "tabs") return agentTabsResult(session);
  // While the shown document holds a filled secret, a selector that tests
  // a value would leak it one match at a time; refuse it up front.
  if (
    options.credentialFiller &&
    session.tabs.size &&
    action !== "fill-secret" &&
    action !== "login" &&
    action !== "vault-describe"
  ) {
    const probed = options.credentialFiller.selectorProbeBlocked(
      sessionId,
      vaultDocumentKey(agentEntry(session)),
      args,
    );
    if (probed) throw browserError("BROWSER_SECRET_FIELD_LOCKED", probed);
  }
  const commandId = randomUUID();
  // Set when this command's result carries the pending `retargeted` notice.
  let reportedRetarget = false;
  setAgentBrowserActivity(session, activity, true, commandId, "started");
  // Branches return pending work (runNative, network capture setup). The
  // command stays active, and its pages unthrottled, until that settles.
  const run = async (): Promise<unknown> => {
    if (!session.tabs.size) {
      if (action === "tab-new") {
        const url = typeof args.url === "string" && args.url.trim()
          ? normalizeAgentBrowserURL(args.url)
          : undefined;
        await openUserTab(session, url);
        session.agentTargetTabId = session.activeTabId;
        return agentTabResult(agentEntry(session), true);
      }
      await openTab(session, undefined, true);
    }
    // Set once, for this command: the agent's tab closed since its last
    // command, so it now acts on the tab in front.
    bindAgentTarget(session);
    if (rawArgv) {
      const argv = rawArgv;
      return queueNativeOperation(
        session,
        async () => {
          await ensureNativeActiveTab(session, signal, argv[0] === "tab");
          const targetEntry = agentEntry(session);
          await targetEntry.ready;
          await keepAgentTabPainted(session, targetEntry);
          return options.agentBrowserRuntime!.runRaw(sessionId, argv, agentBrowserTargets(session), signal);
        },
        signal,
      );
    }
    const actionTarget = (targetEntry: BrowserEntry) => {
      if (!session.agentRetargetPending) return agentActionTarget(targetEntry);
      reportedRetarget = true;
      return { ...agentActionTarget(targetEntry), retargeted: true as const };
    };
    const entry = agentEntry(session);
    const approvalBinding = parseApprovalBinding(args.approvalBinding);
    const runNative = async (
      nativeAction: string,
      nativeArgs: Record<string, unknown> = {},
      nativeSignal: AbortSignal | undefined = signal,
      // Runs in the queued operation right before dispatch, against the
      // tab the action will reach; throw to refuse it.
      beforeDispatch?: (target: BrowserEntry) => Promise<void>,
    ): Promise<
      Record<string, unknown> & {
        target: { tabId: string; url: string; origin: string };
      }
    > => {
      if (!options.agentBrowserRuntime) {
        throw browserError(
          "BROWSER_AUTOMATION_UNAVAILABLE",
          "Browser automation runtime is unavailable",
        );
      }
      return queueNativeOperation(
        session,
        async () => {
          await ensureNativeActiveTab(session, nativeSignal, nativeAction.startsWith("tab-"));
          const targetEntry = agentEntry(session);
          const targetTabId = targetEntry.tabId;
          await targetEntry.ready;
          await keepAgentTabPainted(session, targetEntry);
          await beforeDispatch?.(targetEntry);
          // An approved action may only land on the tab, document, and (for
          // act) element the user approved; checked in the same queued
          // operation that dispatches it.
          // An approved dialog accept names the tab whose dialog the user
          // saw; another tab can show the very same text.
          if (
            nativeAction === "dialog" &&
            typeof nativeArgs.dialogTab === "string" &&
            nativeArgs.dialogTab !== targetEntry.tabId
          ) {
            throw browserError(
              "BROWSER_TARGET_CHANGED",
              "The active tab changed while the action waited for approval, so this dialog is not the one the user approved. Check the dialog and try again.",
            );
          }
          let pressGuarded = false;
          if (approvalBinding && APPROVAL_BOUND_ACTIONS.has(nativeAction)) {
            const boundArg = nativeAction === "drag" ? nativeArgs.targetRef : nativeArgs.ref;
            const ref = typeof boundArg === "string" ? boundArg.replace(/^@/, "") : undefined;
            if (
              approvalBinding.tabId !== targetEntry.tabId ||
              approvalBinding.document !== targetEntry.documentGeneration ||
              (approvalBinding.ref !== undefined && ref !== undefined && approvalBinding.ref !== ref)
            ) {
              throw browserError(
                "BROWSER_TARGET_CHANGED",
                "The page changed while the action waited for approval, so it no longer acts on what the user approved. Take a new snapshot and try again.",
              );
            }
            // Enter lands on whatever has focus: it must still be the
            // element the user approved.
            if (nativeAction === "press" && approvalBinding.focus) {
              const focused = await targetEntry.view.webContents
                .executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [{ code: APPROVAL_FOCUS_SCRIPT }])
                .catch(() => "");
              if (focused !== approvalBinding.focus) {
                throw browserError(
                  "BROWSER_TARGET_CHANGED",
                  "Focus moved while the action waited for approval, so Enter would not reach what the user approved. Focus the field again and retry.",
                );
              }
              // Page script can still move focus before agent-browser
              // delivers the key: a page-side guard cancels a key that
              // lands anywhere but the approved element.
              pressGuarded = await targetEntry.view.webContents
                .executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [
                  { code: approvalArmPressScript(approvalBinding.focus) },
                ])
                .then(() => true, () => false);
            }
          }
          if (targetTabId !== session.activeTabId)
            await emulateAgentFocus(targetEntry);
          const targetBeforeAction = actionTarget(targetEntry);
          let result: Record<string, unknown>;
          if (nativeAction === "tab-select") {
            // A failed selection may still have changed the native target.
            // Require fresh synchronization before the next page action.
            session.nativeActiveTabId = undefined;
          }
          // The tab agent-browser creates for the agent's `tab new` is
          // the agent's: createTarget opens it behind the person's tab.
          if (nativeAction === "tab-new") session.agentOpeningTab = true;
          try {
            result = await options.agentBrowserRuntime!.runAction(
              sessionId,
              nativeAction,
              nativeArgs,
              agentBrowserTargets(session),
              nativeSignal,
            );
          } catch (error) {
            if (
              nativeAction === "tab-select" &&
              isAgentBrowserCommandFailure(error)
            ) {
              const requestedTabId =
                typeof nativeArgs.tabId === "string"
                  ? nativeArgs.tabId
                  : targetTabId;
              throw browserError(
                "BROWSER_TARGET_MISMATCH",
                `Browser automation could not target Orchestrator tab ${requestedTabId}`,
              );
            }
            throw error;
          } finally {
            session.agentOpeningTab = false;
          }
          if (pressGuarded) {
            // An Enter that opened a dialog leaves the page unable to
            // answer: wait briefly, and rely on the guard ending itself.
            const guard = (await Promise.race([
              targetEntry.view.webContents
                .executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [{ code: APPROVAL_DISARM_PRESS_SCRIPT }])
                .catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, 500)),
            ])) as { mismatch?: boolean } | undefined;
            if (guard?.mismatch === true) {
              throw browserError(
                "BROWSER_TARGET_CHANGED",
                "Focus moved before the approved Enter landed, so it was held back and nothing was pressed. Focus the field again and retry.",
              );
            }
          }
          if (
            nativeAction === "tab-select" &&
            typeof nativeArgs.tabId === "string"
          ) {
            session.nativeActiveTabId = nativeArgs.tabId;
            const requestedEntry = session.tabs.get(nativeArgs.tabId);
            // The agent's selection moves the agent, never the tab the
            // person has in front.
            if (requestedEntry && requestedEntry.agentTab === undefined)
              session.agentTargetTabId = nativeArgs.tabId;
          }
          if (nativeAction === "tab-new" || nativeAction === "tab-close") {
            session.nativeActiveTabId = undefined;
          }
          if (nativeAction.startsWith("tab-") || nativeAction === "frame")
            session.snapshotDeltaBaseline = undefined;
          if (nativeAction.startsWith("tab-"))
            await ensureNativeActiveTab(session, nativeSignal, true);
          // A tab the agent just moved to gets drawing now, not on its next
          // command: a new one is shown for a moment first.
          if (nativeAction === "tab-new" || nativeAction === "tab-select")
            await keepAgentTabPainted(session, agentEntry(session));
          const targetAfterAction = session.tabs.get(targetTabId);
          return {
            ...result,
            target: targetAfterAction
              ? actionTarget(targetAfterAction)
              : targetBeforeAction,
          };
        },
        nativeSignal,
      );
    };
    switch (action) {
      case "open": {
        const url = stringArg(
          args,
          "url",
          "URL_REQUIRED",
          "url is required",
        );
        const result = await runNative(action, {
          url: normalizeAgentBrowserURL(url),
        });
        const targetEntry = session.tabs.get(result.target.tabId);
        if (!targetEntry) {
          throw browserError(
            "BROWSER_TARGET_UNAVAILABLE",
            `Browser target Orchestrator tab ${result.target.tabId} is unavailable`,
          );
        }
        const navState =
          targetEntry.tabId === session.activeTabId
            ? pushNavState(options, targetEntry)
            : readNavState(targetEntry);
        return { ...agentNavState(navState), target: result.target };
      }
      case "snapshot": {
        const interactive = Boolean(args.interactive);
        if (args.delta === true) {
          const tabId = agentTargetId(session);
          const baseline = session.snapshotDeltaBaseline;
          const current =
            baseline &&
            baseline.tabId === tabId &&
            baseline.interactive === interactive
              ? baseline
              : undefined;
          const request = async (full: boolean) => {
            const result = await runNative(action, {
              interactive,
              delta: true,
              ...(full ? { full: true } : {}),
            });
            return {
              delta: parseSnapshotDelta(result.snapshot),
              boundary: result._boundary,
            };
          };
          let full = args.full === true || !current;
          let response = await request(full);
          if (
            !full &&
            response.delta.kind !== "full" &&
            response.delta.baseRevision !== current?.revision
          ) {
            full = true;
            response = await request(true);
          }
          if (full && response.delta.kind !== "full") {
            throw browserError(
              "BROWSER_AUTOMATION_INVALID_OUTPUT",
              "Browser snapshot delta output was invalid",
            );
          }
          // Anything that invalidated the baseline while this snapshot was in
          // flight (a background tab closing, a profile switch) must win over
          // a response captured before it.
          session.snapshotDeltaBaseline =
            agentTargetId(session) === tabId &&
            session.snapshotDeltaBaseline === baseline
              ? { tabId, interactive, revision: response.delta.revision }
              : undefined;
          return {
            ...response.delta,
            ...(response.boundary ? { _boundary: response.boundary } : {}),
            untrustedExternalContent: true,
          };
        }
        session.snapshotDeltaBaseline = undefined;
        const result = await runNative(action, { interactive });
        if (typeof result.snapshot !== "string") {
          throw browserError(
            "BROWSER_AUTOMATION_INVALID_OUTPUT",
            "Browser snapshot output was invalid",
          );
        }
        return {
          text: result.snapshot,
          refs: result.refs,
          ...(result._boundary ? { _boundary: result._boundary } : {}),
          target: result.target,
          untrustedExternalContent: true,
        };
      }
      case "act": {
        const instruction = stringArg(
          args,
          "instruction",
          "INVALID_ARGUMENT",
          "instruction is required",
        );
        // An approval whose description matched no element approved none:
        // a later match would act on something the user never saw.
        if (approvalBinding && !approvalBinding.ref) {
          throw browserError(
            "BROWSER_TARGET_CHANGED",
            "The user approved this action before Orchestrator could find the element it acts on. Take a new snapshot and try again.",
          );
        }
        const postcondition = actionPostcondition(args);
        const verb =
          typeof args.action === "string" && args.action.trim()
            ? args.action.trim()
            : "click";
        if (!ACT_VERBS.has(verb)) {
          throw browserError(
            "INVALID_ARGUMENT",
            `Unsupported act verb: ${verb}`,
          );
        }
        const value =
          verb === "fill" || verb === "type"
            ? stringArg(
                args,
                "value",
                "INVALID_ARGUMENT",
                "value is required",
                true,
              )
            : undefined;
        const nth =
          typeof args.nth === "number" && Number.isFinite(args.nth)
            ? Math.trunc(args.nth)
            : undefined;
        const nativeArgsForRef = (ref: string) =>
          value !== undefined ? { ref, text: value } : { ref };
        const snapshotOnce = async (): Promise<{
          text: string;
          refs: unknown;
        }> => {
          const result = await runNative("snapshot", { interactive: true });
          if (typeof result.snapshot !== "string") {
            throw browserError(
              "BROWSER_AUTOMATION_INVALID_OUTPUT",
              "Browser snapshot output was invalid",
            );
          }
          return { text: result.snapshot, refs: result.refs };
        };
        const unresolved = (
          outcome: "ambiguous" | "no-match",
          candidates: unknown,
          snapshot: string,
        ) => {
          // These outcomes hand the agent a tree of their own, so a later
          // delta must not be measured against the one it replaced.
          session.snapshotDeltaBaseline = undefined;
          return {
            outcome,
            instruction,
            ...(outcome === "ambiguous" ? { candidates } : {}),
            snapshot,
            untrustedExternalContent: true as const,
          };
        };
        let inputWasDispatched = false;
        const performMatchedAction = async (
          candidate: ActCandidate,
          retried: boolean,
          beforeSnapshot: string,
        ) => {
          const actionEntry = agentEntry(session);
          const before = actionFacts(actionEntry);
          const generations = {
            documentGeneration: actionEntry.documentGeneration,
            navigationGeneration: actionEntry.navigationGeneration,
            blockedNavigationGeneration:
              actionEntry.blockedNavigationGeneration,
          };
          // URL/text expectations can already be true before the input is
          // dispatched. Capture that fact first so an immediately successful
          // native wait is not misreported as an application effect caused by
          // this action.
          const postconditionWasSatisfied = postcondition
            ? await actionPostconditionSatisfiedBeforeDispatch(
                postcondition,
                actionEntry,
                runNative,
              )
            : false;
          const result = await runNative(
            verb,
            nativeArgsForRef(candidate.ref),
          );
          inputWasDispatched = true;
          const observed = postcondition
            ? await observeActionPostcondition(
                postcondition,
                session,
                actionEntry,
                generations,
                beforeSnapshot,
                postconditionWasSatisfied,
                result,
                runNative,
                signal,
              )
            : undefined;
          const resultEntry = agentEntry(session);
          const navigation =
            resultEntry.tabId !== actionEntry.tabId ||
            actionEntry.navigationGeneration >
              generations.navigationGeneration
              ? { status: "observed" }
              : actionEntry.blockedNavigationGeneration >
                  generations.blockedNavigationGeneration
                ? { status: "cancelled", reason: "beforeunload" }
                : { status: "not-observed" };
          return {
            // "matched" remains element-resolution status. inputDispatched and
            // postcondition report the distinct action/application outcomes.
            outcome: "matched",
            resolvedRef: candidate.ref,
            candidate,
            result,
            inputDispatched: true,
            before,
            after: actionFacts(resultEntry),
            navigation,
            ...(observed ? { postcondition: observed } : {}),
            retried,
            untrustedExternalContent: true,
          };
        };

        const snapshot1 = await snapshotOnce();
        const match1 = matchInstruction(instruction, snapshot1.refs, {
          nth,
        });
        if (match1.outcome !== "matched")
          return unresolved(
            match1.outcome,
            "candidates" in match1 ? match1.candidates : undefined,
            snapshot1.text,
          );

        try {
          return await performMatchedAction(
            match1.candidate,
            false,
            snapshot1.text,
          );
        } catch (error) {
          // Element attributes/positions on real pages shift between the
          // snapshot that resolved a ref and the action that uses it, going
          // stale — this is the one case worth a single automatic retry
          // (re-snapshot, re-match the *original* instruction, try once
          // more) rather than making the agent notice and redo the whole
          // snapshot->click chain itself, which is the entire point of this
          // primitive. Any other failure, or a second stale ref, rethrows as
          // itself — an honest failure beats silently doing nothing on a
          // mutating action, and this must not become an unbounded loop
          // (mirrors ensureNativeActiveTab's "retry once, then surface
          // reality" convention elsewhere in this file).
          // A stale-ref failure is known to happen before dispatch. Once the
          // native action resolves, no observation failure may replay a
          // potentially non-idempotent action.
          if (inputWasDispatched || !isStaleReferenceError(error))
            throw error;
          const snapshot2 = await snapshotOnce();
          const match2 = matchInstruction(instruction, snapshot2.refs, {
            nth,
          });
          if (match2.outcome !== "matched") {
            return unresolved(
              match2.outcome,
              "candidates" in match2 ? match2.candidates : undefined,
              snapshot2.text,
            );
          }
          return performMatchedAction(
            match2.candidate,
            true,
            snapshot2.text,
          );
        }
      }
      case "click":
        if (args.human === true) assertPanelPainted(session);
        return runNative(action, {
          ref: stringArg(
            args,
            "ref",
            "REFERENCE_REQUIRED",
            "ref is required",
          ),
          ...(args.human === true ? { human: true } : {}),
        }, signal, args.human === true ? async () => assertPanelPainted(session) : undefined);
      case "dblclick":
      case "focus":
      case "hover":
      case "highlight":
      case "scrollintoview":
      case "check":
      case "uncheck":
        return runNative(action, {
          ref: stringArg(
            args,
            "ref",
            "REFERENCE_REQUIRED",
            "ref is required",
          ),
        });
      case "fill":
      case "type":
        return runNative(action, {
          ref: stringArg(
            args,
            "ref",
            "REFERENCE_REQUIRED",
            "ref is required",
          ),
          text: stringArg(
            args,
            "text",
            "INVALID_ARGUMENT",
            "text is required",
            true,
          ),
        });
      case "press": {
        // Backspace or Delete in a filled field would leave a value the
        // redactor no longer recognises; such keys never reach it.
        // Checked now as a fast failure, and again in the queue right
        // before the key goes out: a queued focus can move into the field.
        const refuseIfFilledFieldFocused = async (pressed: BrowserEntry) => {
          const locked = await options.credentialFiller?.keyPressBlocked(
            sessionId,
            vaultDocumentKey(pressed),
            vaultCdp(pressed),
          );
          if (locked) throw browserError("BROWSER_SECRET_FIELD_LOCKED", locked);
        };
        await refuseIfFilledFieldFocused(agentEntry(session));
        return runNative(
          action,
          {
            key: stringArg(
              args,
              "key",
              "INVALID_ARGUMENT",
              "key is required",
            ),
          },
          signal,
          refuseIfFilledFieldFocused,
        );
      }
      case "drag":
        if (args.human === true) assertPanelPainted(session);
        return runNative(action, {
          ref: stringArg(
            args,
            "ref",
            "REFERENCE_REQUIRED",
            "ref is required",
          ),
          targetRef: stringArg(
            args,
            "targetRef",
            "REFERENCE_REQUIRED",
            "target ref is required",
          ),
          ...(args.human === true ? { human: true } : {}),
        }, signal, args.human === true ? async () => assertPanelPainted(session) : undefined);
      case "unhighlight":
        return agentURLResult(await unhighlightEntry(entry));
      case "tabs":
        return agentTabsResult(session);
      case "tab-new": {
        const url =
          typeof args.url === "string" && args.url.trim()
            ? normalizeAgentBrowserURL(args.url)
            : undefined;
        await runNative(action, { url });
        return agentTabResult(agentEntry(session), true);
      }
      case "tab-select": {
        await runNative(action, {
          tabId: stringArg(
            args,
            "tabId",
            "TAB_ID_REQUIRED",
            "tabId is required",
          ),
        });
        return agentTabResult(agentEntry(session), true);
      }
      case "tab-close": {
        const tabId =
          typeof args.tabId === "string" && args.tabId.trim()
            ? args.tabId.trim()
            : agentTargetId(session);
        if (session.tabs.size === 1) {
          throw browserError(
            "CANNOT_CLOSE_LAST_TAB",
            "The only browser tab cannot be closed",
          );
        }
        const closing = session.tabs.get(tabId);
        if (!closing)
          throw browserError(
            "TAB_NOT_FOUND",
            `Browser tab ${tabId} does not exist`,
          );
        await closing.driver().close(signal);
        // The agent closed its own tab: its next command takes the tab in
        // front without reporting `retargeted` (that means the person
        // closed it).
        if (session.agentTargetTabId === tabId) session.agentTargetTabId = undefined;
        return { closedTabId: tabId, ...agentTabsResult(session) };
      }
      case "scroll":
        return runNative(action, {
          direction: stringArg(
            args,
            "direction",
            "INVALID_ARGUMENT",
            "direction is required",
          ),
          amount: numberArg(args.amount, 1, 5_000) || 600,
        });
      case "select":
        return runNative(action, {
          ref: stringArg(
            args,
            "ref",
            "REFERENCE_REQUIRED",
            "ref is required",
          ),
          value: stringArg(
            args,
            "value",
            "INVALID_ARGUMENT",
            "value is required",
            true,
          ),
        });
      case "get": {
        const property = stringArg(
          args,
          "property",
          "INVALID_ARGUMENT",
          "property is required",
        );
        const result = await runNative(action, {
          property,
          ref:
            typeof args.ref === "string" && args.ref.trim()
              ? args.ref
              : undefined,
        });
        const value = result.value ?? result[property];
        const safeValue =
          property === "url"
            ? sanitizeBrowserURL(String(value ?? ""))
            : property === "title"
              ? sanitizeBrowserTitle(String(value ?? ""))
              : value;
        return {
          ...result,
          ...(property === "url" || property === "title"
            ? { [property]: safeValue }
            : {}),
          value: safeValue,
        };
      }
      case "wait":
        return runNative(action, args);
      case "frame":
      case "dialog":
        return runNative(action, args);
      case "devtools-open":
      case "devtools-close": {
        const operation = action.slice(
          "devtools-".length,
        ) as BrowserDevToolsInput["operation"];
        return devtoolsAction(session, operation);
      }
      case "screenshot": {
        // A typed 2FA code may be visible in this tab's document. Checked
        // now as a fast failure, and again for the tab the queued capture
        // actually reads, since a tab switch can happen while it waits.
        const refuseIfCodeOnScreen = async (shown: BrowserEntry) => {
          const filler = options.credentialFiller;
          if (!filler) return;
          const blocked = await filler.screenshotBlocked(sessionId, vaultDocumentKey(shown), vaultCdp(shown));
          if (blocked) throw browserError("BROWSER_SECRET_ON_SCREEN", blocked);
        };
        await refuseIfCodeOnScreen(agentEntry(session));
        if (!options.agentBrowserRuntime) {
          throw browserError(
            "BROWSER_AUTOMATION_UNAVAILABLE",
            "Browser automation runtime is unavailable",
          );
        }
        return queueNativeOperation(
          session,
          async () => {
            await ensureNativeActiveTab(session, signal);
            const targetEntry = agentEntry(session);
            await targetEntry.ready;
            await keepAgentTabPainted(session, targetEntry);
            await refuseIfCodeOnScreen(targetEntry);
            try {
              const result = await options.agentBrowserRuntime!.screenshot(
                sessionId,
                agentBrowserTargets(session),
                signal,
                { annotate: args.annotate === true },
              );
              return { ...result, target: actionTarget(targetEntry) };
            } catch (error) {
              if (!isAgentBrowserTimeout(error)) throw error;
              const image = await captureScreenshotFallback(targetEntry, signal);
              if (image.isEmpty()) {
                throw browserError("SCREENSHOT_UNAVAILABLE", "The browser page could not be captured");
              }
              const png = image.toPNG();
              if (png.length > MAX_SCREENSHOT_BYTES) {
                throw browserError("SCREENSHOT_UNAVAILABLE", "Browser screenshot exceeded Orchestrator's size limit");
              }
              const { width, height } = image.getSize();
              return {
                data: png.toString("base64"),
                width,
                height,
                target: actionTarget(targetEntry),
                untrustedExternalContent: true as const,
              };
            }
          },
          signal,
        );
      }
      case "network-start":
        // A viewer tab shows the agent browser's page; it is not a page
        // agent-browser drives, so its capture would not be the agent's.
        if (entry.agentTab !== undefined)
          throw browserError(
            "BROWSER_TARGET_MISMATCH",
            `Browser automation could not target Orchestrator tab ${entry.tabId}`,
          );
        return startNetworkCapture(
          session,
          entry,
          networkDurationArg(args.durationSeconds),
          () => syncBackgroundThrottling(session),
        );
      case "network-status":
        return networkCaptureStatus(networkEntryFor(session));
      case "network-list":
        return networkCaptureResult(networkEntryFor(session));
      case "network-stop":
        return stopNetworkCapture(networkEntryFor(session), "stopped");
      case "network-clear":
        return clearNetworkCapture(networkEntryFor(session));
      case "vault-describe":
      case "fill-secret":
      case "login": {
        const filler = options.credentialFiller;
        if (!filler) {
          throw browserError("BROWSER_VAULT_UNAVAILABLE", "The credential vault is unavailable");
        }
        // The daemon always stamps the session's project; "" is a
        // standalone session, which may use only all-projects items.
        if (typeof args.projectId !== "string") {
          throw browserError("BROWSER_VAULT_UNAVAILABLE", "Credential fills need the daemon's project scope");
        }
        const projectId = args.projectId;
        const optional = (key: string) =>
          typeof args[key] === "string" && args[key] ? (args[key] as string) : undefined;
        const describedAction = action === "vault-describe" ? optional("action") : action;
        const field = args.field;
        if (describedAction === "fill-secret" && field !== "username" && field !== "password" && field !== "totp") {
          throw browserError("INVALID_ARGUMENT", "field must be username, password, or totp");
        }
        if (describedAction === "fill-secret" && !optional("itemId")) {
          throw browserError("INVALID_ARGUMENT", "item is required");
        }
        // fill-secret types into the field at <ref>: focus it first so the
        // filler checks that exact element (type, visibility, frame origin).
        if (action === "fill-secret") {
          await runNative("focus", {
            ref: stringArg(args, "ref", "REFERENCE_REQUIRED", "ref is required"),
          });
        }
        const target = agentEntry(session);
        await ensureDebugger(target);
        const fillTarget = {
          cdp: target.view.webContents.debugger,
          sessionId,
          projectId,
          pageURL: () => target.view.webContents.getURL(),
          pageTitle: () => target.view.webContents.getTitle(),
          documentKey: () => `${target.tabId}:${target.documentGeneration}`,
          signal,
          approvedOrigin: optional("approvedOrigin"),
          requestedOrigin: optional("origin"),
        };
        // Probe, verify and insert run in the session's operation queue, like
        // every other agent action: nothing else can move focus between
        // the verification and the insert.
        return queueNativeOperation<unknown>(
          session,
          () => {
            if (action === "vault-describe") {
              return filler.describe(fillTarget, { action: describedAction ?? "login", itemId: optional("itemId") });
            }
            if (action === "fill-secret") {
              return filler.fillSecret(fillTarget, {
                itemId: optional("itemId")!,
                field: field as "username" | "password" | "totp",
              });
            }
            return filler.login(fillTarget, { itemId: optional("itemId") });
          },
          signal,
        );
      }
      case "console":
        return normalizeNativeMessages(await runNative(action), action);
      case "errors": {
        const native = normalizeNativeMessages(
          await runNative(action),
          action,
        );
        return {
          ...native,
          messages: [...native.messages, ...browserSignalMessages(session)],
        };
      }
      case "describe": {
        // Internal: the daemon's approval gate asks what a click, act,
        // or Enter would act on before it lets the action run.
        const describeEntry = agentEntry(session);
        await describeEntry.ready;
        const contents = describeEntry.view.webContents;
        const describeDocument = describeEntry.documentGeneration;
        const described = await describePanelApprovalTarget({
          action: typeof args.action === "string" ? args.action : "",
          image: args.image === true,
          ref: typeof args.ref === "string" ? args.ref : undefined,
          instruction:
            typeof args.instruction === "string" ? args.instruction : undefined,
          nth:
            typeof args.nth === "number" && Number.isFinite(args.nth)
              ? Math.trunc(args.nth)
              : undefined,
          snapshot: async () => {
            const result = await runNative("snapshot", { interactive: true });
            // The facts below come from describeEntry; a snapshot of
            // another tab must not be merged with them.
            if (result.target.tabId !== describeEntry.tabId) {
              throw browserError(
                "BROWSER_TARGET_MISMATCH",
                "The active tab changed while describing the action",
              );
            }
            return { refs: result.refs };
          },
          page: {
            url: contents.getURL(),
            title: contents.getTitle(),
            evaluate: (code) =>
              contents.executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [{ code }]),
            capture: async (rect) => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              const bounded = new Promise<undefined>((resolve) => {
                timer = setTimeout(() => resolve(undefined), APPROVAL_CAPTURE_TIMEOUT_MS);
                signal?.addEventListener("abort", () => resolve(undefined), { once: true });
              });
              try {
                const image = await Promise.race([contents.capturePage(rect), bounded]);
                return !image || image.isEmpty() ? undefined : image.toPNG().toString("base64");
              } finally {
                if (timer) clearTimeout(timer);
              }
            },
          },
        });
        // The facts, image, and binding must all be of one document: if
        // the tab moved on while they were read, discard them and let the
        // daemon ask for a fresh read.
        if (
          agentEntry(session) !== describeEntry ||
          describeEntry.documentGeneration !== describeDocument
        ) {
          throw browserError(
            "BROWSER_TARGET_CHANGED",
            "The page changed while Orchestrator was reading it. Take a new snapshot and try again.",
          );
        }
        const boundRef =
          described.resolvedRef ??
          (typeof args.ref === "string" ? args.ref.replace(/^@/, "") : undefined);
        return {
          ...described,
          binding: {
            tabId: describeEntry.tabId,
            document: describeDocument,
            ...(boundRef ? { ref: boundRef } : {}),
            ...(described.focus ? { focus: described.focus } : {}),
          },
        };
      }
      default:
        throw browserError(
          "INVALID_ARGUMENT",
          `Unsupported browser action: ${action}`,
        );
    }
  };
  try {
    const result = await run();
    // Delivered: only a successful result that carried it clears the notice.
    if (reportedRetarget) session.agentRetargetPending = false;
    const filler = options.credentialFiller;
    if (!filler) return result;
    // Mask by element as well as by string: a filled field's current
    // value is masked even after it was edited.
    const shown = session.tabs.size ? agentEntry(session) : undefined;
    return shown
      ? filler.scrubLive(sessionId, vaultDocumentKey(shown), vaultCdp(shown), result)
      : filler.scrub(sessionId, result);
  } finally {
    setAgentBrowserActivity(session, activity, false, commandId, "finished");
  }
  };
}
