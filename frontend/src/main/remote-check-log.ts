import { checksSayUnreachable, countFailedCheck, type FailedChecks } from "../shared/remote-host-health";

type Outage = { failed: FailedChecks; silent?: FailedChecks; codes: Set<string>; unreachable: boolean };

/** Logs a host's connection changes, not every retry. Only the host's ID, a fixed code and numbers are written. */
export class RemoteCheckLog {
	private readonly outages = new Map<string, Outage>();
	private readonly connected = new Set<string>();

	constructor(private readonly write: (line: string) => void = (line) => console.log(line)) {}

	passed(hostId: string, durationMs: number): void {
		const outage = this.outages.get(hostId);
		this.outages.delete(hostId);
		if (this.connected.has(hostId) && !outage) return;
		this.connected.add(hostId);
		this.line(hostId, `connected attempt=${(outage?.failed.checks ?? 0) + 1} durationMs=${durationMs}${outage ? ` afterMs=${Date.now() - outage.failed.since}` : ""}`);
	}

	/**
	 * silent: nothing answered, which in time makes the host unreachable. answering: the check
	 * failed while the live connection still carried traffic. refused: the check ended for another reason.
	 */
	failed(hostId: string, code: string, durationMs: number, kind: "silent" | "answering" | "refused"): void {
		const outage = this.outages.get(hostId) ?? { failed: { since: Date.now(), checks: 0 }, codes: new Set<string>(), unreachable: false };
		this.outages.set(hostId, outage);
		outage.failed = countFailedCheck(outage.failed);
		outage.silent = kind === "silent" ? countFailedCheck(outage.silent) : undefined;
		if (!outage.codes.has(code)) {
			outage.codes.add(code);
			this.line(hostId, `check failed code=${code} attempt=${outage.failed.checks} durationMs=${durationMs}${kind === "answering" ? " connection=answering" : ""}`);
		}
		if (outage.unreachable || !checksSayUnreachable(outage.silent)) return;
		outage.unreachable = true;
		this.line(hostId, `unreachable code=${code} attempt=${outage.failed.checks} afterMs=${Date.now() - outage.failed.since}`);
	}

	/** An add or edit that was not saved. */
	editFailed(hostId: string, code: string): void {
		this.line(hostId, `edit refused code=${code}`);
	}

	forget(hostId: string | undefined): void {
		if (!hostId) return;
		this.outages.delete(hostId);
		this.connected.delete(hostId);
	}

	private line(hostId: string, text: string): void {
		this.write(`[remotes] host=${hostId.replace(/[^\w-]/g, "").slice(0, 80)} ${text}`);
	}
}
