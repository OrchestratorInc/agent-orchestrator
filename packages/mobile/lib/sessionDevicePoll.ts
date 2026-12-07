/**
 * Whether the machine serves devices: the desktop's Developer mode is on, the
 * user turned device support on, and it has started.
 */
export function deviceSupportOn(status: { available?: boolean; enabled: boolean; state: string }): boolean {
	return status.available === true && status.enabled && status.state !== "off";
}

/** How often whether device support is on is checked again. */
export const DEVICE_SUPPORT_CHECK_MS = 30_000;
/** How often the lease is read while the session holds a device. */
export const LEASE_HELD_MS = 3_000;
/** How often it is read while the session holds none (an agent may open one). */
export const LEASE_IDLE_MS = 10_000;
/** How long to wait after a failed read: a dead machine is not hammered. */
export const LEASE_FAILED_MS = 30_000;

/**
 * Polls a session's device lease the way the desktop does: only while device
 * support is on (checked rarely), quickly while a device is held, slowly
 * otherwise, and slowest after a failure. The lease is read alongside the
 * support check rather than after it, so a session's device shows as soon as
 * the session does; once support was off, its recheck reads no lease. Each
 * read waits for the last to settle, so a slow relay never stacks requests.
 * Returns the stop function.
 */
export function startSessionDevicePoll<Lease>(
	read: { supportOn: () => Promise<boolean>; lease: () => Promise<Lease | null> },
	onLease: (lease: Lease | null) => void,
	now: () => number = Date.now,
): () => void {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let supportOn: boolean | undefined;
	let supportCheckedAt = -Infinity;
	const tick = async () => {
		let wait: number;
		try {
			let lease: Lease | null = null;
			if (now() - supportCheckedAt >= DEVICE_SUPPORT_CHECK_MS) {
				const alongside = supportOn !== false ? read.lease() : undefined;
				// Its failure is reported below, or moot when support is off.
				alongside?.catch(() => {});
				supportOn = await read.supportOn();
				supportCheckedAt = now();
				if (supportOn) lease = await (alongside ?? read.lease());
			} else if (supportOn) {
				lease = await read.lease();
			}
			if (!supportOn) {
				if (!stopped) onLease(null);
				wait = DEVICE_SUPPORT_CHECK_MS;
			} else {
				if (!stopped) onLease(lease);
				wait = lease ? LEASE_HELD_MS : LEASE_IDLE_MS;
			}
		} catch {
			wait = LEASE_FAILED_MS;
		}
		if (!stopped) timer = setTimeout(() => void tick(), wait);
	};
	void tick();
	return () => {
		stopped = true;
		if (timer !== undefined) clearTimeout(timer);
	};
}

/** How many sessions' last leases are remembered. */
const REMEMBERED_LEASES = 100;
const remembered = new Map<string, unknown>();

/**
 * The lease last seen for a session on a machine, so reopening the session
 * shows its device at once while the poll confirms it.
 */
export function rememberedLease<Lease>(key: string): Lease | null {
	return (remembered.get(key) as Lease | undefined) ?? null;
}

/** Records the lease the poll saw, forgetting the oldest beyond REMEMBERED_LEASES. */
export function rememberLease(key: string, lease: unknown): void {
	remembered.delete(key);
	if (lease === null) return;
	remembered.set(key, lease);
	if (remembered.size > REMEMBERED_LEASES) remembered.delete(remembered.keys().next().value as string);
}
