import { parentPort, workerData } from "node:worker_threads";
import { readWrappedSnapshot, type WrappedTally } from "./wrapped-stats";

const { file, year, tally } = workerData as { file: string; year: number; tally: WrappedTally | null };
parentPort?.postMessage(readWrappedSnapshot(file, year, tally));
