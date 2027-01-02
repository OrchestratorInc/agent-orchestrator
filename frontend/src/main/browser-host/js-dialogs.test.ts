// @vitest-environment node
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { type JavaScriptDialogContents, wireJavaScriptDialogs } from "./js-dialogs";

function fakeContents() {
  const contents = new EventEmitter();
  const debuggerEvents = new EventEmitter();
  const nativeBox = vi.fn();
  const cancelled = vi.fn();
  contents.on("-run-dialog", nativeBox);
  contents.on("-cancel-dialogs", cancelled);
  const closeFromDevTools = (result: boolean, userInput = "") =>
    debuggerEvents.emit("message", {}, "Page.javascriptDialogClosed", { result, userInput });
  const runDialog = () => {
    const callback = vi.fn();
    contents.emit("-run-dialog", { dialogType: "confirm", messageText: "sure?" }, callback);
    return callback;
  };
  return {
    contents: Object.assign(contents, { debugger: debuggerEvents }) as unknown as JavaScriptDialogContents,
    nativeBox,
    cancelled,
    runDialog,
    closeFromDevTools,
  };
}

describe("wireJavaScriptDialogs", () => {
  it("holds an agent tab's dialog without a native box until DevTools answers it", () => {
    const fake = fakeContents();
    wireJavaScriptDialogs(fake.contents, () => true);

    const callback = fake.runDialog();
    expect(fake.nativeBox).not.toHaveBeenCalled();

    fake.closeFromDevTools(false);
    expect(callback).toHaveBeenCalledWith(false, "");
    expect(fake.cancelled).not.toHaveBeenCalled();
  });

  it("shows a user tab's dialog natively and closes that box when DevTools answers it", () => {
    const fake = fakeContents();
    wireJavaScriptDialogs(fake.contents, () => false);

    fake.runDialog();
    expect(fake.nativeBox).toHaveBeenCalledTimes(1);

    fake.closeFromDevTools(true);
    expect(fake.cancelled).toHaveBeenCalledTimes(1);
  });

  it("shows a still-held dialog natively once the agent stops driving the tab", () => {
    const fake = fakeContents();
    const releaseHeld = wireJavaScriptDialogs(fake.contents, () => true);

    fake.runDialog();
    releaseHeld();
    expect(fake.nativeBox).toHaveBeenCalledTimes(1);
    releaseHeld();
    expect(fake.nativeBox).toHaveBeenCalledTimes(1);
  });

  it("forgets held dialogs that navigation cancelled", () => {
    const fake = fakeContents();
    const releaseHeld = wireJavaScriptDialogs(fake.contents, () => true);

    fake.runDialog();
    fake.contents.emit?.("-cancel-dialogs");
    releaseHeld();
    expect(fake.nativeBox).not.toHaveBeenCalled();
  });

  it("leaves dialogs alone when Electron has no internal dialog listener", () => {
    const contents = new EventEmitter();
    const release = wireJavaScriptDialogs(contents as unknown as JavaScriptDialogContents, () => true);
    expect(contents.listenerCount("-run-dialog")).toBe(0);
    expect(release).toBeTypeOf("function");
  });
});
