import { PanelBrowserRuntime } from "@ao/browser-engine-optional/cdp";
import type { AgentBrowserRuntime } from "../agent-browser-runtime";
import type { BrowserAutomationRuntime, PanelBrowserRuntimeOptions } from "./engine-contract";
import { remoteHostOfBrowserSession } from "./utils";

type LentRuntime = BrowserAutomationRuntime & Pick<AgentBrowserRuntime, "runRaw" | "hasActiveClient">;

const isLent = (sessionId: string): boolean => remoteHostOfBrowserSession(sessionId) !== undefined;

/** The Panel engine, with browsers lent to other computers on agent-browser: they send its raw argv. */
export class LendingPanelBrowserRuntime extends PanelBrowserRuntime implements BrowserAutomationRuntime {
	constructor(options: PanelBrowserRuntimeOptions, private readonly lent: LentRuntime) {
		super(options);
	}

	override async prepare(): Promise<void> {
		await Promise.all([super.prepare(), this.lent.prepare()]);
	}

	override runAction(...args: Parameters<BrowserAutomationRuntime["runAction"]>): ReturnType<BrowserAutomationRuntime["runAction"]> {
		return isLent(args[0]) ? this.lent.runAction(...args) : super.runAction(...args);
	}

	override screenshot(...args: Parameters<BrowserAutomationRuntime["screenshot"]>): ReturnType<BrowserAutomationRuntime["screenshot"]> {
		return isLent(args[0]) ? this.lent.screenshot(...args) : super.screenshot(...args);
	}

	override reconcileTargets(sessionId: string): void {
		if (isLent(sessionId)) this.lent.reconcileTargets(sessionId);
		else super.reconcileTargets(sessionId);
	}

	override closeSession(sessionId: string): Promise<void> {
		return isLent(sessionId) ? this.lent.closeSession(sessionId) : super.closeSession(sessionId);
	}

	override async dispose(): Promise<void> {
		await Promise.all([super.dispose(), this.lent.dispose()]);
	}

	runRaw(...args: Parameters<AgentBrowserRuntime["runRaw"]>): ReturnType<AgentBrowserRuntime["runRaw"]> {
		return this.lent.runRaw(...args);
	}

	hasActiveClient(sessionId: string): boolean {
		return !isLent(sessionId) || this.lent.hasActiveClient(sessionId);
	}
}
