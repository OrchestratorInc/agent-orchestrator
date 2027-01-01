import type { WebContents } from "electron";
import type { AgentBrowserDebugger } from "./engine-contract";

/**
 * Calls `onPerson` when a person presses the mouse or a key on a page, and
 * returns the debugger to give the agent. CDP keys never raise
 * before-input-event, but CDP presses look like a person's, so the agent's are
 * counted as they pass through that debugger. Wheel and moves are not reported.
 * `onAgent` runs before every command the agent sends the page, which waits for
 * what it returns.
 */
export function watchPersonInput(
  contents: Pick<WebContents, "on"> & { debugger?: AgentBrowserDebugger },
  onPerson: () => void,
  onAgent?: (method: string) => Promise<unknown> | undefined,
): AgentBrowserDebugger | undefined {
  const agentPresses = new Set<symbol>();
  contents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type !== "mouseDown") return;
    const [press] = agentPresses;
    if (press) agentPresses.delete(press);
    else onPerson();
  });
  contents.on("before-input-event", (_event, input) => {
    if (input.type !== "keyDown" || input.meta || input.control) return;
    if (!["Shift", "Alt", "Meta", "Control"].includes(input.key)) onPerson();
  });
  const real = contents.debugger;
  if (!real) return undefined;
  const sendCommand: AgentBrowserDebugger["sendCommand"] = (...args) => {
    const [method, params] = args;
    const send = () => {
      if (method !== "Input.dispatchMouseEvent" || params?.type !== "mousePressed") return real.sendCommand(...args);
      const press = Symbol();
      agentPresses.add(press);
      return real.sendCommand(...args).finally(() => agentPresses.delete(press));
    };
    const ready = onAgent?.(method);
    return ready ? ready.then(send) : send();
  };
  return withSendCommand(real, sendCommand);
}

/** `real` with another sendCommand. */
export function withSendCommand(
  real: AgentBrowserDebugger,
  sendCommand: AgentBrowserDebugger["sendCommand"],
): AgentBrowserDebugger {
  return new Proxy(real, {
    get: (target, key) => {
      if (key === "sendCommand") return sendCommand;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
