import { createContext, useContext } from "react";

export const WorkerLabelContext = createContext(false);

export function useWorkerLabels() {
	return useContext(WorkerLabelContext);
}
