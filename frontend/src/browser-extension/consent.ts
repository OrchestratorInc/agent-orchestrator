// Per-session consent. The first command from an AO session opens a small
// extension window asking the user to allow it; only a person can answer
// (agents cannot reach extension pages, and their tab group never contains
// one). Nothing runs for a session until it is allowed.

import type { ChromeApi } from "./chrome-api";
import { BridgeError, isRecord } from "./protocol";

const APPROVALS_KEY = "aoApprovals";
const DENIALS_KEY = "aoDenials";
/** Approval entry for "allow every AO session in this Chrome". */
const ALL_SESSIONS = "*";
const CONSENT_TIMEOUT_MS = 120_000;
const DENIAL_COOLDOWN_MS = 10 * 60_000;

export type Approval = { approvedAt: number; trusted: boolean };
export type ConsentDecision = { type: "ao-consent-decision"; sessionId: string; allow: boolean; trusted: boolean; allSessions?: boolean };

type Pending = {
	promise: Promise<Approval>;
	resolve: (approval: Approval) => void;
	reject: (error: Error) => void;
	windowId?: number;
};

export class ConsentManager {
	private readonly pending = new Map<string, Pending>();
	/** Counts revokes, so an ask that a revoke overtook opens no prompt. */
	private revocations = 0;
	private readonly sessionRevocations = new Map<string, number>();
	private storing: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly chrome: ChromeApi,
		private readonly now: () => number = Date.now,
	) {}

	start(): void {
		this.chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
			if (!isRecord(message) || message.type !== "ao-consent-decision") return;
			// Decisions come only from the extension's own consent page.
			if (sender.id !== this.chrome.runtime.id || !String(sender.url ?? "").startsWith(this.chrome.runtime.getURL("consent.html"))) return;
			// Answer only once the decision is stored, so the page closes after it.
			this.decide(message as unknown as ConsentDecision).then(
				() => sendResponse({ ok: true }),
				(error) => sendResponse({ ok: false, error: String(error) }),
			);
			return true as unknown as void;
		});
		this.chrome.windows.onRemoved.addListener((windowId) => {
			for (const [sessionId, pending] of this.pending) {
				if (pending.windowId === windowId) {
					this.pending.delete(sessionId);
					pending.reject(new BridgeError("BROWSER_CHROME_CONSENT_DENIED", "The user closed the Orchestrator consent window"));
				}
			}
		});
	}

	async approvals(): Promise<Record<string, Approval>> {
		const stored = await this.chrome.storage.local.get(APPROVALS_KEY);
		return isRecord(stored[APPROVALS_KEY]) ? (stored[APPROVALS_KEY] as Record<string, Approval>) : {};
	}

	/**
	 * Resolve once the session is allowed; ask the user if it is not. An
	 * aborted signal stops this caller's wait with BROWSER_COMMAND_CANCELED,
	 * so a cancelled command never goes on to act once the user answers; the
	 * prompt stays open for the session's other commands.
	 */
	async ensure(sessionId: string, signal?: AbortSignal): Promise<Approval> {
		if (!signal) return this.ask(sessionId);
		throwIfCanceled(signal);
		let onAbort!: () => void;
		const aborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(canceled());
			signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([this.ask(sessionId, signal), aborted]);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	private async ask(sessionId: string, signal?: AbortSignal): Promise<Approval> {
		const generation = this.generationOf(sessionId);
		const approvals = await this.approvals();
		if (this.generationOf(sessionId) !== generation) throw stopped();
		const approval = approvals[sessionId] ?? approvals[ALL_SESSIONS];
		if (approval) return approval;
		const denials = await this.denials();
		const deniedUntil = denials[sessionId];
		if (deniedUntil && deniedUntil > this.now()) {
			throw new BridgeError("BROWSER_CHROME_CONSENT_DENIED", "The user denied this Orchestrator-managed session access to Chrome; ask them to allow it from the Orchestrator Browser Bridge menu");
		}
		if (this.generationOf(sessionId) !== generation) throw stopped();
		const existing = this.pending.get(sessionId);
		if (existing) return existing.promise;
		throwIfCanceled(signal);
		let resolve!: (approval: Approval) => void;
		let reject!: (error: Error) => void;
		const promise = new Promise<Approval>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		const pending: Pending = { promise, resolve, reject };
		this.pending.set(sessionId, pending);
		const timer = setTimeout(() => {
			if (this.pending.get(sessionId) !== pending) return;
			this.pending.delete(sessionId);
			void this.closePrompt(pending);
			reject(new BridgeError("BROWSER_CHROME_CONSENT_TIMEOUT", "Nobody answered the Orchestrator consent prompt in Chrome"));
		}, CONSENT_TIMEOUT_MS);
		promise.then(
			() => clearTimeout(timer),
			() => clearTimeout(timer),
		);
		try {
			const window = await this.chrome.windows.create({
				url: this.chrome.runtime.getURL(`consent.html?session=${encodeURIComponent(sessionId)}`),
				type: "popup",
				width: 440,
				height: 600,
				focused: true,
			});
			pending.windowId = window.id;
			if (this.pending.get(sessionId) !== pending) await this.closePrompt(pending);
		} catch (error) {
			this.pending.delete(sessionId);
			reject(new BridgeError("BROWSER_CHROME_CONSENT_UNAVAILABLE", `Could not ask for consent: ${String(error)}`));
		}
		return promise;
	}

	async decide(decision: ConsentDecision): Promise<void> {
		// Claim the prompt first: the consent window may close while the
		// decision is being stored, and that must not count as a denial.
		const pending = this.pending.get(decision.sessionId);
		this.pending.delete(decision.sessionId);
		if (decision.allow) {
			const approval = { approvedAt: this.now(), trusted: decision.trusted };
			await this.serialized(async () => {
				const approvals = await this.approvals();
				approvals[decision.allSessions === true ? ALL_SESSIONS : decision.sessionId] = approval;
				await this.chrome.storage.local.set({ [APPROVALS_KEY]: approvals });
			});
			const denials = await this.denials();
			delete denials[decision.sessionId];
			await this.chrome.storage.local.set({ [DENIALS_KEY]: denials });
			pending?.resolve(approval);
		} else {
			const denials = await this.denials();
			denials[decision.sessionId] = this.now() + DENIAL_COOLDOWN_MS;
			await this.chrome.storage.local.set({ [DENIALS_KEY]: denials });
			pending?.reject(new BridgeError("BROWSER_CHROME_CONSENT_DENIED", "The user denied this Orchestrator-managed session access to Chrome"));
		}
		if (pending) await this.closePrompt(pending);
	}

	/** The approval a session runs under, if any. */
	approvalFor(approvals: Record<string, Approval>, sessionId: string): Approval | undefined {
		return approvals[sessionId] ?? approvals[ALL_SESSIONS];
	}

	/**
	 * Revoke one session, or every session (the kill switch). A session ending
	 * leaves "allow every session" alone; a person revoking one session also
	 * ends it, or that session would stay allowed.
	 */
	async revoke(sessionId?: string, includeAllSessions = false): Promise<void> {
		if (sessionId) this.sessionRevocations.set(sessionId, (this.sessionRevocations.get(sessionId) ?? 0) + 1);
		else this.revocations += 1;
		await this.serialized(async () => {
			const approvals = sessionId ? await this.approvals() : {};
			if (sessionId) delete approvals[sessionId];
			if (includeAllSessions) delete approvals[ALL_SESSIONS];
			await this.chrome.storage.local.set({ [APPROVALS_KEY]: approvals });
		});
		for (const [id, pending] of this.pending) {
			if (sessionId && id !== sessionId) continue;
			this.pending.delete(id);
			pending.reject(stopped());
			await this.closePrompt(pending);
		}
	}

	/** Runs one read-and-write of the stored approvals at a time, so none restores what another removed. */
	private serialized<T>(work: () => Promise<T>): Promise<T> {
		const run = this.storing.then(work);
		this.storing = run.catch(() => undefined);
		return run;
	}

	private async closePrompt(pending: Pending): Promise<void> {
		if (pending.windowId !== undefined) await this.chrome.windows.remove(pending.windowId).catch(() => undefined);
	}

	private generationOf(sessionId: string): number {
		return this.revocations + (this.sessionRevocations.get(sessionId) ?? 0);
	}

	private async denials(): Promise<Record<string, number>> {
		const stored = await this.chrome.storage.local.get(DENIALS_KEY);
		return isRecord(stored[DENIALS_KEY]) ? (stored[DENIALS_KEY] as Record<string, number>) : {};
	}
}

function canceled(): BridgeError {
	return new BridgeError("BROWSER_COMMAND_CANCELED", "Browser command was canceled");
}

function throwIfCanceled(signal?: AbortSignal): void {
	if (signal?.aborted) throw canceled();
}

function stopped(): BridgeError {
	return new BridgeError("BROWSER_CHROME_STOPPED", "The user stopped Orchestrator agents in Chrome");
}
