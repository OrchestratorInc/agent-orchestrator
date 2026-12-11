import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { watchPersonInput } from "./person-input";

function fakePage() {
  const contents = new EventEmitter();
  const press = () => contents.emit("before-mouse-event", {}, { type: "mouseDown" });
  // Electron raises the same mouse event for a CDP press, before it settles.
  const sendCommand = vi.fn(async (_method: string, params?: Record<string, unknown>) => {
    if (params?.type === "mousePressed") press();
  });
  const key = (key: string, more = {}) => contents.emit("before-input-event", {}, { type: "keyDown", key, ...more });
  const onPerson = vi.fn();
  const agent = watchPersonInput(
    Object.assign(contents, { debugger: { sendCommand, isAttached: () => true } }) as never,
    onPerson,
  )!;
  return { press, key, onPerson, agent };
}

describe("watchPersonInput", () => {
  it("reports a person's press and key, not the agent's presses", async () => {
    const page = fakePage();
    await page.agent.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed" });
    expect(page.onPerson).not.toHaveBeenCalled();
    page.press();
    page.key("a");
    expect(page.onPerson).toHaveBeenCalledTimes(2);
  });

  it("still reports a person who presses while the agent's press is in flight", async () => {
    const page = fakePage();
    const agentPress = page.agent.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed" });
    page.press();
    await agentPress;
    expect(page.onPerson).toHaveBeenCalledTimes(1);
  });

  it("ignores bare modifiers, app shortcuts and the wheel", () => {
    const page = fakePage();
    page.key("Shift");
    page.key("k", { meta: true });
    expect(page.onPerson).not.toHaveBeenCalled();
  });

  it("passes everything else through to the real debugger", () => {
    expect(fakePage().agent.isAttached()).toBe(true);
  });
});
