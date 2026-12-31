import { randomUUID } from "node:crypto";
import { annotationSessionFor } from "./annotations";
import { ensureDebugger } from "./network-capture";
import type { BrowserEntry } from "./types";

const AGENT_PAUSE_MS = 300;

// Sent on the outermost frame for an element inside one, with the element as relatedTarget.
const DISPATCH_PICK = `function (name) {
  let node = this;
  for (let frame; (frame = node.ownerDocument.defaultView?.frameElement); ) node = frame;
  const relatedTarget = node === this ? null : this;
  return !node.dispatchEvent(new MouseEvent(name, { composed: true, cancelable: true, relatedTarget }));
}`;

export type ElementPicker = {
  /** Turns the picker on or off to match the tab; `resend` for when the page may have lost it. */
  sync(resend?: boolean): Promise<void>;
  /** Highlights what is under a mouse that has not moved. */
  repoint(): void;
  /** The agent's own clicks must reach the page. */
  pauseForAgent(): void;
  handleDebuggerEvent(method: string, params: Record<string, unknown>): void;
  handleDetach(): void;
};

/**
 * Chrome's own element picker (the one DevTools uses), on while a tab is
 * annotating and no comment box is open. The page's preload hears a pick as an
 * event on the element, under a random name the page cannot know. Chrome's
 * highlight has no border, so the preload draws its own under the pointer.
 */
export function createElementPicker(entry: BrowserEntry, onFailed: () => void): ElementPicker {
  const contents = entry.view.webContents;
  const pickEvent = `pick-${randomUUID()}`;
  let on: boolean | undefined;
  let pointer: { x: number; y: number } | undefined;
  let agentPause: ReturnType<typeof setTimeout> | undefined;

  const send = <Result>(method: string, params?: Record<string, unknown>) =>
    contents.debugger.sendCommand(method, params) as Promise<Result>;

  const setMode = async (mode: "searchForNode" | "none"): Promise<void> => {
    if (contents.debugger?.isAttached())
      await send("Overlay.setInspectMode", { mode, highlightConfig: {} });
  };

  const sendPointer = (): void => contents.send("browser:annotation:pointer", (on && pointer) || null);

  const repoint = (): void => {
    if (on && pointer) contents.sendInputEvent({ type: "mouseMove", ...pointer });
  };

  // A closing tab has no page any more.
  const sync = async (resend = false): Promise<void> => {
    if (!entry.view.webContents) return;
    const wanted = entry.annotationEnabled && !agentPause && !annotationSessionFor(entry)?.draft;
    if (wanted === Boolean(on) && !(resend && on !== undefined)) return;
    on = wanted;
    sendPointer();
    if (!wanted) return setMode("none").catch(() => undefined);
    contents.send("browser:annotation:pickEvent", pickEvent);
    try {
      await ensureDebugger(entry);
      if (!on) return;
      await Promise.all([send("Overlay.enable"), setMode("searchForNode")]);
      repoint();
    } catch {
      if (on && entry.view.webContents) onFailed();
    }
  };

  const openComment = async (backendNodeId: unknown): Promise<boolean> => {
    const { frameTree } = await send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
    const { executionContextId } = await send<{ executionContextId: number }>("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id,
      worldName: "orchestrator-annotate",
    });
    const { object } = await send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId, executionContextId });
    const { result } = await send<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: DISPATCH_PICK,
      arguments: [{ value: pickEvent }],
    });
    void send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => undefined);
    return result.value === true;
  };

  const pick = async (backendNodeId: unknown): Promise<void> => {
    on = false;
    void setMode("none").catch(() => undefined);
    if (!(await openComment(backendNodeId).catch(() => false))) await sync();
  };

  contents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseMove") pointer = { x: mouse.x, y: mouse.y };
    else if (mouse.type === "mouseLeave") pointer = undefined;
    else return;
    if (on) sendPointer();
  });

  return {
    sync,
    repoint,
    handleDebuggerEvent: (method, params) => {
      if (on && method === "Overlay.inspectNodeRequested") void pick(params.backendNodeId);
    },
    handleDetach: () => {
      if (on) setTimeout(() => void sync(true), 0);
    },
    pauseForAgent: () => {
      if (!on && !agentPause) return;
      clearTimeout(agentPause);
      agentPause = setTimeout(() => {
        agentPause = undefined;
        void sync();
      }, AGENT_PAUSE_MS);
      void sync();
    },
  };
}
