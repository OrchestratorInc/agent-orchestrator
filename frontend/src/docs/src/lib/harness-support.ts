import harnessRows from "../../.generated/agent-harnesses.json";

export type HarnessSupport = { terminal: boolean; chat: boolean; reviewer: boolean };

const HARNESSES = new Map<string, HarnessSupport>(harnessRows.map((row) => [row.id, row]));

/** Which interfaces a harness supports, from the generated harness list. */
export function harnessSupport(id: string): HarnessSupport | undefined {
  return HARNESSES.get(id);
}
