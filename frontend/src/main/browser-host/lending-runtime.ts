import { PanelBrowserRuntime } from "@ao/browser-engine-optional/cdp";
import type { AgentBrowserRuntime } from "../agent-browser-runtime";
import type { BrowserAutomationRuntime, PanelBrowserRuntimeOptions } from "./engine-contract";
import { remoteHostOfBrowserSession } from "./utils";

type NativeRuntime = BrowserAutomationRuntime & Pick<AgentBrowserRuntime, "runRaw" | "hasActiveClient">;

const isLent = (sessionId: string): boolean => remoteHostOfBrowserSession(sessionId) !== undefined;

/**
 * The Panel engine, with two kinds of session on agent-browser: browsers lent to
 * other computers, which send its raw argv, and any while Browser scripts are off.
 */
export class LendingPanelBrowserRuntime extends PanelBrowserRuntime implements BrowserAutomationRuntime {
	private readonly scriptsOff = new Set<string>();

	constructor(options: PanelBrowserRuntimeOptions, private readonly native: NativeRuntime) {
		super(options);
	}

	override async prepare(): Promise<void> {
		await Promise.all([super.prepare(), this.native.prepare()]);
	}

	override runAction(...args: Parameters<BrowserAutomationRuntime["runAction"]>): ReturnType<BrowserAutomationRuntime["runAction"]> {
		return this.onAgentBrowser(args[0]) ? this.native.runAction(...args) : super.runAction(...args);
	}

	override screenshot(...args: Parameters<BrowserAutomationRuntime["screenshot"]>): ReturnType<BrowserAutomationRuntime["screenshot"]> {
		return this.onAgentBrowser(args[0]) ? this.native.screenshot(...args) : super.screenshot(...args);
	}

	override reconcileTargets(sessionId: string): void {
		if (this.onAgentBrowser(sessionId)) this.native.reconcileTargets(sessionId);
		else super.reconcileTargets(sessionId);
	}

	override closeSession(sessionId: string): Promise<void> {
		const native = this.onAgentBrowser(sessionId);
		this.scriptsOff.delete(sessionId);
		return native ? this.native.closeSession(sessionId) : super.closeSession(sessionId);
	}

	onAgentBrowser(sessionId: string): boolean {
		return isLent(sessionId) || this.scriptsOff.has(sessionId);
	}

	async useAgentBrowser(sessionId: string, on: boolean): Promise<boolean> {
		if (isLent(sessionId) || this.scriptsOff.has(sessionId) === on) return false;
		await this.closeSession(sessionId);
		if (on) this.scriptsOff.add(sessionId);
		return true;
	}

	override async dispose(): Promise<void> {
		await Promise.all([super.dispose(), this.native.dispose()]);
	}

	runRaw(...args: Parameters<AgentBrowserRuntime["runRaw"]>): ReturnType<AgentBrowserRuntime["runRaw"]> {
		return this.native.runRaw(...args);
	}

	hasActiveClient(sessionId: string): boolean {
		return !this.onAgentBrowser(sessionId) || this.native.hasActiveClient(sessionId);
	}
}
