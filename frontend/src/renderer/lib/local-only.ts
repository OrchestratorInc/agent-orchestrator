import { aoBridge } from "./bridge";

export const isLocalOnly = (): boolean => aoBridge.appState?.localOnly?.() === true;
