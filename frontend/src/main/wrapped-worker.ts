import { parentPort } from "node:worker_threads";
import { readWrappedStats, wrappedDatabasePath } from "./wrapped-stats";

parentPort?.postMessage(readWrappedStats(wrappedDatabasePath(), 2026));
