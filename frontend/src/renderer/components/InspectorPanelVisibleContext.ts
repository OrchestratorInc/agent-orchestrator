import { createContext } from "react";

/**
 * Whether the inspector's rail is on screen: open, or still sliding closed.
 * The rail's host provides it, so opening or closing the rail re-renders only
 * what reads it, not the session view that built the inspector.
 */
export const InspectorPanelVisibleContext = createContext(true);
