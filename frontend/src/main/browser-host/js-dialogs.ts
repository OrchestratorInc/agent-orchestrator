// Electron (v44) shows `alert`/`confirm` through an internal `-run-dialog`
// listener (a native message box) and closes it on `-cancel-dialogs`, but it
// never learns when DevTools resolves the dialog with
// `Page.handleJavaScriptDialog`. The browser engine resolves dialogs that way,
// so without this wiring the native box stays on screen after the page moved on.

type RunDialogListener = (...args: unknown[]) => unknown;

/** The `WebContents` slice this needs; Electron's typings omit its internal events. */
export type JavaScriptDialogContents = {
  listeners?(event: string): Function[];
  removeListener?(event: string, listener: RunDialogListener): unknown;
  on(event: string, listener: RunDialogListener): unknown;
  emit?(event: string, ...args: unknown[]): boolean;
  debugger?: {
    on(event: "message", listener: (event: unknown, method: string, params?: unknown) => void): unknown;
  };
};

/**
 * While `holdForAgent()` is true, a page dialog is held without a native box so
 * the engine handles it over DevTools (`page.on("dialog")`, `handleDialog`,
 * `BROWSER_DIALOG_OPEN`). Otherwise Electron shows its native box, which closes
 * as soon as DevTools resolves the dialog. Returns `releaseHeld`, which shows any
 * still-held dialog natively once the agent stops driving the tab.
 */
export function wireJavaScriptDialogs(
  contents: JavaScriptDialogContents,
  holdForAgent: () => boolean,
): () => void {
  const { listeners, removeListener, emit } = contents;
  if (!listeners || !removeListener || !emit) return () => undefined;
  const native = listeners.call(contents, "-run-dialog") as RunDialogListener[];
  // An Electron without the internal listener: leave its dialogs alone.
  if (native.length === 0) return () => undefined;
  for (const listener of native) removeListener.call(contents, "-run-dialog", listener);

  let held: unknown[][] = [];
  const showNatively = (args: unknown[]) => {
    for (const listener of native) listener.apply(contents, args);
  };

  contents.on("-run-dialog", (...args: unknown[]) => {
    if (holdForAgent()) held.push(args);
    else showNatively(args);
  });
  // Navigation or teardown cancels every dialog; Chromium drops held ones too.
  contents.on("-cancel-dialogs", () => {
    held = [];
  });
  contents.debugger?.on("message", (_event, method, params) => {
    if (method !== "Page.javascriptDialogClosed") return;
    const settled = held.shift();
    if (!settled) {
      // A native box may be showing; DevTools already answered the page.
      emit.call(contents, "-cancel-dialogs");
      return;
    }
    const callback = settled[settled.length - 1];
    const closed = (params ?? {}) as { result?: unknown; userInput?: unknown };
    // Chromium already resolved the dialog; this only releases Electron's handle.
    if (typeof callback === "function") {
      callback(closed.result === true, typeof closed.userInput === "string" ? closed.userInput : "");
    }
  });

  return () => {
    const pending = held;
    held = [];
    for (const args of pending) showNatively(args);
  };
}
