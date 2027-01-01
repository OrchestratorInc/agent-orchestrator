import { randomUUID } from "node:crypto";
import { annotationSessionFor } from "./annotations";
import { ensureDebugger } from "./network-capture";
import type { BrowserEntry } from "./types";

const AGENT_PAUSE_MS = 300;
const CURSOR_WAIT_MS = 200;

const CURSOR_TIP = { x: 4, y: 18 };
const CURSOR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M4 18V11a7 7 0 1 1 7 7Z" fill="#2f6be0" stroke="#fff" stroke-width="4" paint-order="stroke" style="filter:drop-shadow(0 1px 1.5px rgb(0 0 0/.35))"/></svg>`;
const CURSOR = `url("data:image/svg+xml,${encodeURIComponent(CURSOR_SVG)}") ${CURSOR_TIP.x} ${CURSOR_TIP.y}, crosshair`;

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
  /** The agent's input waits for this to reach the page. Fails while the user writes a comment there. */
  pauseForAgent(): Promise<void>;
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
  let busy = 0;
  let off: Promise<unknown> = Promise.resolve();
  let agentPaused = false;
  let resume: ReturnType<typeof setTimeout> | undefined;

  const send = <Result>(method: string, params?: Record<string, unknown>) =>
    contents.debugger.sendCommand(method, params) as Promise<Result>;

  const setMode = async (mode: "searchForNode" | "none"): Promise<void> => {
    if (contents.debugger?.isAttached())
      await send("Overlay.setInspectMode", { mode, highlightConfig: {} });
  };

  const turnOff = (): void => {
    on = false;
    off = setMode("none").catch(() => undefined);
  };

  const sendPointer = (): void => contents.send("browser:annotation:pointer", (on && pointer) || null);

  // With the picker on, the page keeps the cursor of the last spot where it saw
  // the mouse. So that spot is a corner of the overlay that has our cursor.
  const showCursor = async (): Promise<void> => {
    contents.send("browser:annotation:cursor", CURSOR);
    await Promise.race([
      send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 }),
      new Promise((resolve) => setTimeout(resolve, CURSOR_WAIT_MS)),
    ]);
  };

  const repoint = (): void => {
    if (on && pointer) contents.sendInputEvent({ type: "mouseMove", ...pointer });
  };

  // A closing tab has no page any more.
  const sync = async (resend = false, retried = false): Promise<void> => {
    if (!entry.view.webContents) return;
    const wanted = entry.agentTab === undefined && entry.annotationEnabled && !agentPaused && !annotationSessionFor(entry)?.draft;
    if (wanted === Boolean(on) && !(resend && on !== undefined)) return;
    if (wanted) on = true;
    else turnOff();
    sendPointer();
    if (!wanted) {
      contents.send("browser:annotation:cursor", "");
      await off;
      return;
    }
    contents.send("browser:annotation:pickEvent", pickEvent);
    busy += 1;
    try {
      await ensureDebugger(entry);
      await showCursor();
      if (!on) return;
      await Promise.all([send("Overlay.enable"), setMode("searchForNode")]);
    } catch {
      if (!on || !entry.view.webContents) return;
      // The connection can drop on the way, so one more try.
      if (retried) onFailed();
      else setTimeout(() => void sync(true, true), 0);
    } finally {
      busy -= 1;
    }
    repoint();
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
    turnOff();
    busy += 1;
    const opened = await openComment(backendNodeId).catch(() => false);
    busy -= 1;
    if (!opened) await sync();
  };

  contents.on("before-mouse-event", (event, mouse) => {
    if (busy && mouse.type === "mouseMove" && mouse.x === 0 && mouse.y === 0) return;
    const held = busy > 0 && entry.annotationEnabled && !agentPaused;
    if (held && (mouse.type === "mouseMove" || mouse.type === "mouseDown")) event.preventDefault();
    // Chrome lets a press through to the page unless its picker saw a move first.
    else if (on && mouse.type === "mouseDown") contents.sendInputEvent({ type: "mouseMove", x: mouse.x, y: mouse.y });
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
    pauseForAgent: async () => {
      agentPaused = true;
      clearTimeout(resume);
      void sync();
      await off;
      clearTimeout(resume);
      resume = setTimeout(() => {
        agentPaused = false;
        void sync();
      }, AGENT_PAUSE_MS);
      if (annotationSessionFor(entry)?.draft)
        throw new Error("The user is writing a comment on this page. Try again later, or use another tab.");
    },
  };
}
