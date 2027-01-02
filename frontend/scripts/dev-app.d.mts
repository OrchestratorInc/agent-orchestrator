export declare function devAppName(checkoutDir: string): string;
export declare function brandDevAppBundle(options: {
	executablePath: string;
	name: string;
	icon: string;
	register?: (bundle: string) => unknown;
}): { bundle: string; changed: boolean };
export declare function prepareDevApp(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): { name: string; changed?: boolean };
export declare function devProcesses(psOutput: string, checkoutFrontendDir: string, platform?: NodeJS.Platform): { electron: number[]; forge: number[] };
export declare function stopProcesses(
	pids: number[],
	options: {
		timeoutMs: number;
		kill?: (pid: number, signal: NodeJS.Signals) => void;
		isAlive?: (pid: number) => boolean;
		sleep?: (ms: number) => Promise<void>;
		now?: () => number;
	},
): Promise<{ stopped: number[]; killed: number[] }>;
