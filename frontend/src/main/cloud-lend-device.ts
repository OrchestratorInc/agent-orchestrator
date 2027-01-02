// This computer's identity for lending to Cloud sessions (ADR 0010): a device
// ID, the rows the person switched on (off by default), and the lend device
// token AO Cloud issued for it, encrypted with the OS keychain. The file sits
// in the Cloud data dir under ~/.ao. The token is bound to the account that
// registered it, so another account's sign-in never uses it.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import type { LendRows } from "./cloud-lend";

export const CLOUD_LEND_FILE = "cloud-lend.json";

type Stored = {
	version: 1;
	deviceId: string;
	rows: LendRows;
	account?: string;
	/** The token, encrypted, base64. */
	token?: string;
};

export type CloudLendDeviceDeps = {
	dataDir(): string;
	/** Encrypts with the OS keychain, or null when it can't protect secrets. */
	encrypt(text: string): Buffer | null;
	decrypt(data: Buffer): string;
	/** The signed-in account's user ID, or null when signed out. */
	account(): Promise<string | null>;
	/** A request to AO Cloud as the signed-in person. */
	request(method: "POST", path: string, body: unknown): Promise<{ status: number; body: string }>;
	name(): string;
	platform(): "macos" | "windows" | "linux";
};

export type CloudLendStatus = { screen: boolean; signedIn: boolean };

const OFF: LendRows = { screen: false, browser: false };

export function createCloudLendDevice(deps: CloudLendDeviceDeps) {
	let stored: Stored | undefined;
	let changing: Promise<unknown> = Promise.resolve();
	/** Switching off counts at once; the file, and what Settings shows, follow. */
	let held = false;
	let latest = 0;
	const file = () => path.join(deps.dataDir(), CLOUD_LEND_FILE);

	const load = async (): Promise<Stored> => {
		if (stored) return stored;
		try {
			const parsed = JSON.parse(await readFile(file(), "utf8")) as Partial<Stored>;
			if (parsed.version === 1 && typeof parsed.deviceId === "string" && /^[0-9a-f-]{36}$/i.test(parsed.deviceId)) {
				stored = {
					version: 1, deviceId: parsed.deviceId,
					rows: { screen: parsed.rows?.screen === true, browser: false },
					...(typeof parsed.account === "string" ? { account: parsed.account } : {}),
					...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
				};
				return stored;
			}
		} catch {
			// No file, or one this app can't read: start over, with every row off.
		}
		stored = { version: 1, deviceId: randomUUID(), rows: { ...OFF } };
		return stored;
	};

	const save = async (next: Stored) => {
		await mkdir(deps.dataDir(), { recursive: true, mode: 0o700 });
		const staging = `${file()}.${process.pid}.tmp`;
		await writeFile(staging, JSON.stringify(next), { mode: 0o600 });
		await chmod(staging, 0o600);
		await rename(staging, file());
		stored = next;
	};

	/** One change at a time, each from what the one before it saved. */
	const change = (on: boolean, next: (current: Stored) => Promise<Stored> | Stored): Promise<void> => {
		const mine = ++latest;
		if (!on) held = true;
		const run = changing.catch(() => undefined).then(async () => {
			await save(await next(await load()));
			if (mine === latest) held = false;
		});
		changing = run;
		return run;
	};

	const register = async (current: Stored, account: string): Promise<Stored> => {
		const response = await deps.request("POST", "/api/cloud/v1/me/lend/devices", {
			deviceId: current.deviceId, name: deps.name().slice(0, 80) || "Computer", platform: deps.platform(),
		});
		let parsed: { token?: unknown; message?: unknown } = {};
		try {
			parsed = JSON.parse(response.body) as typeof parsed;
		} catch {
			// The status says enough.
		}
		if (response.status !== 201 || typeof parsed.token !== "string") {
			const message = typeof parsed.message === "string" ? parsed.message : `AO Cloud didn't register this computer (${response.status}).`;
			throw new AoError("CLOUD_LEND_REGISTER_FAILED", message);
		}
		const encrypted = deps.encrypt(parsed.token);
		if (!encrypted) throw new AoError("CLOUD_LEND_NO_KEYCHAIN", "This computer can't store the lending key securely.");
		return { ...current, account, token: encrypted.toString("base64") };
	};

	const readToken = (current: Stored): string | undefined => {
		try {
			return current.token && deps.decrypt(Buffer.from(current.token, "base64"));
		} catch {
			return undefined;
		}
	};

	return {
		async status(): Promise<CloudLendStatus> {
			const [current, account] = await Promise.all([load(), deps.account()]);
			return { screen: current.rows.screen && !!account && current.account === account, signedIn: !!account };
		},
		/** The rows now, for the lender (sync: loaded before it starts). */
		rows(): LendRows {
			return stored && !held ? { ...stored.rows } : { ...OFF };
		},
		load,
		/** Switches the screen row; switching it on registers this computer first. */
		setScreen(on: boolean): Promise<void> {
			return change(on, async (saved) => {
				let current = saved;
				if (on) {
					const account = await deps.account();
					if (!account) throw new AoError("CLOUD_LEND_SIGNED_OUT", "Sign in to Orchestrator Cloud to use this.");
					if (!readToken(current) || current.account !== account) current = await register(current, account);
				}
				return { ...current, rows: { screen: on, browser: false } };
			});
		},
		/** This computer's device and token for the signed-in account, if registered. */
		async device(): Promise<{ deviceId: string; token: string } | null> {
			const [current, account] = await Promise.all([load(), deps.account()]);
			if (!current.token || !account || current.account !== account) return null;
			const token = readToken(current);
			if (!token) throw new AoError("CLOUD_LEND_KEY_UNREADABLE", "This computer can't read its lending key.");
			return { deviceId: current.deviceId, token };
		},
		/** AO Cloud revoked the token: forget it and switch every row off. */
		forget(): Promise<void> {
			return change(false, (current) => ({ version: 1, deviceId: current.deviceId, rows: { ...OFF } }));
		},
	};
}
