import { describe, expect, it, vi } from "vitest";
import { createBrowserControl } from "./browser-control";

describe("createBrowserControl", () => {
  it("stops the agent when a person takes over and lets it go on after they give back", async () => {
    const onChange = vi.fn();
    const control = createBrowserControl(onChange);
    const agent = control.agentSignal("s1");
    const hold = control.take("s1");
    expect(control.take("s1", "Sign in")).toBe(hold);
    expect(agent.aborted).toBe(true);
    expect(control.agentSignal("s2").aborted).toBe(false);
    control.giveBack("s1");
    await expect(hold.ended).resolves.toBe("returned");
    expect(control.hold("s1")).toBeUndefined();
    expect(control.agentSignal("s1").aborted).toBe(false);
    expect(onChange.mock.calls).toEqual([["s1", true], ["s1", false]]);
  });

  it("ignores a Give back meant for an older hold", () => {
    const control = createBrowserControl(() => undefined);
    const first = control.take("s1");
    control.giveBack("s1", first.id);
    const second = control.take("s1", "Pay");
    control.giveBack("s1", first.id);
    expect(control.hold("s1")).toBe(second);
    expect(second.reason).toBe("Pay");
    control.giveBack("s1", second.id);
    expect(control.hold("s1")).toBeUndefined();
  });

  it("ends a hold as closed when its browser closes", async () => {
    const control = createBrowserControl(() => undefined);
    const hold = control.take("s1");
    control.close("s1");
    await expect(hold.ended).resolves.toBe("closed");
  });
});
