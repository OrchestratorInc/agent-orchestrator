import { createContext } from "react";

export { isOrchestratorGreetingNote, orchestratorFallbackGreeting } from "../../../../../packages/shared/chat/orchestrator-greeting";

/** What a greeting turn that could not run needs from its chat: the turns already sent again, and whether another agent can be picked. */
export const GreetingFallbackContext = createContext<{ resent: ReadonlySet<string>; canSwitchAgent: boolean }>({ resent: new Set(), canSwitchAgent: false });
