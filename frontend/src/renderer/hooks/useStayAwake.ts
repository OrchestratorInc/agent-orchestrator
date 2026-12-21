import { apiErrorException } from "../lib/api-error-exception";
import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { mobileStatusQueryKey } from "../lib/mobile-status-key";
import { awakeCapability, awakeQueryKey, type AwakeState, fetchAwakeState, useAwake } from "./useAwake";

type MobileStatus = components["schemas"]["MobileStatusResponse"];
// idleFallback: the sidebar asked for wake, not specifically closed-lid wake,
// so a lid setup failure must still leave idle wake on.
// rememberIfNoBattery: the sidebar asked; save the choice for boot when the
// daemon reports no battery, read when the request runs so a click before
// mobile status loads is still remembered.
type Change = { on: boolean; lidClosed?: boolean; rememberMobile?: boolean; idleFallback?: boolean; rememberIfNoBattery?: boolean };
const mutationKey = ["stay-awake-toggle"] as const;
const outcomeKey = ["stay-awake-toggle", "outcome"] as const;

/** The desktop and mobile controls share intent, pending state, and ownership. */
export function useStayAwake(enabled = true) {
	const cache = useQueryClient();
	const awake = useAwake(enabled);
	const mobile = useQuery({
		queryKey: mobileStatusQueryKey,
		enabled,
		queryFn: async ({ signal }) => {
			const { data, error } = await apiClient.GET("/api/v1/mobile/status", { signal });
			if (error) throw apiErrorException(error);
			if (!data) throw new Error("Mobile status is unavailable");
			return data;
		},
		// Status can spawn host probes; the sidebar only refreshes stale data on
		// mount/focus. Connect Mobile owns its separate pairing-pending interval.
		staleTime: 60_000,
		refetchOnWindowFocus: true,
		refetchInterval: false,
		retry: false,
	});
	const sessions = awake.state?.sessions?.filter((s) => !s.endedAt) ?? [];
	const rules = awake.state?.paused ? [] : awake.state?.rules?.filter((r) => r.enabled && !r.suppressed) ?? [];
	const desktopOn = sessions.length > 0 || rules.length > 0 || !!awake.state?.active;
	const desktopLid = sessions.some((s) => s.lidClosed) || rules.some((r) => r.lidClosed) || !!awake.state?.lidActive;
	const pending = useMutationState<Change>({
		filters: { mutationKey, status: "pending" },
		select: (m) => m.state.variables as Change,
	});
	const intent = pending.at(-1);
	// One outcome for every control: the newest settled toggle's failure shows in
	// each Stay Awake switch (the footer menu, the rail's, Settings), not only in
	// the one that was clicked. It is kept in its own cache entry, which every
	// toggle overwrites as it settles, so a success clears it even after that
	// mutation is gone from the mutation cache. A newer toggle in flight hides it.
	const { data: lastError = null } = useQuery<string | null>({
		queryKey: outcomeKey,
		queryFn: () => null,
		enabled: false,
		initialData: null,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: Number.POSITIVE_INFINITY,
	});
	const busy = useIsMutating({ mutationKey }) > 0 || awake.busy;
	// Requested ownership must stay clearable even when a rule is waiting or a
	// safety stop has released the host assertion. Actual wake is separate.
	const active = !!awake.state?.active || !!mobile.data?.keepAwake?.active;
	const on = intent?.on ?? (desktopOn || !!mobile.data?.keepAwake?.enabled || active);
	// Status also includes recovery/lid errors unrelated to an inactive request.
	const pauseReason = awake.state?.paused ? awake.state.reason : undefined;
	const reason = pauseReason === "low_battery" || pauseReason === "critical_heat" || pauseReason === "battery_unknown"
		? pauseReason : undefined;
	const latestChange = () => cache.getMutationCache().findAll({ mutationKey, status: "pending" }).at(-1)?.state.variables as Change | undefined;
	const currentState = () => cache.getQueryData<AwakeState>(awakeQueryKey) ?? awake.state;
	const mutation = useMutation({
		mutationKey,
		scope: { id: "stay-awake-toggle" },
		onSettled: (_data, error) => {
			cache.setQueryData<string | null>(outcomeKey, error instanceof Error ? error.message : null);
		},
		mutationFn: async (change: Change) => {
			// Serialize writes across controls and coalesce clicks made while a request
			// is in flight. The newest pending intent is what the user sees.
			const isLatest = () => latestChange() === change;
			if (!isLatest()) return;
			await cache.cancelQueries({ queryKey: mobileStatusQueryKey });
			if (!isLatest()) return;
			const current = currentState();
			const currentLid = current?.sessions?.some((s) => !s.endedAt && s.lidClosed)
				|| (!current?.paused && current?.rules?.some((r) => r.enabled && !r.suppressed && r.lidClosed)) || current?.lidActive;
			const updateMobile = async (on: boolean, lidClosed: boolean) => {
				const { data, error } = await apiClient.POST("/api/v1/mobile/keep-awake", { body: { enabled: on, lidClosed } });
				if (error) throw apiErrorException(error);
				if (!data) throw new Error("Mobile status is unavailable");
				cache.setQueryData<MobileStatus>(mobileStatusQueryKey, data);
			};
			// The lid POST answers before the native helper acknowledges its lease
			// (two-second scan), so its response says "starting". Re-read until the
			// helper settles; otherwise that transient reason stays cached.
			const confirmLid = async () => {
				const deadline = Date.now() + 5_000;
				while (isLatest() && cache.getQueryData<MobileStatus>(mobileStatusQueryKey)?.keepAwake?.lidReason === "starting" && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 500));
					try {
						const { data } = await apiClient.GET("/api/v1/mobile/status");
						if (!data) break;
						cache.setQueryData<MobileStatus>(mobileStatusQueryKey, data);
					} catch {
						break;
					}
				}
			};
			const start = async () => {
				let latest = await awake.actAsync({ kind: "start", request: { scope: "ao", sessionId: "", mode: "indefinite", lidClosed: false } });
				// A successful POST writes a lease; the native helper acknowledges it
				// on its next two-second scan. Keep the shared intent pending until
				// that acknowledgement instead of flashing an inactive warning.
				const deadline = Date.now() + 5_000;
				while (isLatest() && !latest.active && !latest.paused && (!latest.reason || latest.reason === "starting" || latest.reason === "helper_unavailable") && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 500));
					let timeout: number | undefined;
					try {
						const confirmed = await Promise.race([
							cache.fetchQuery<AwakeState>({ queryKey: awakeQueryKey, queryFn: fetchAwakeState, staleTime: 0 }),
							new Promise<undefined>((resolve) => { timeout = window.setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
						]);
						if (!confirmed) break;
						latest = confirmed;
					} catch {
						// An unavailable status endpoint must not leave the controls busy.
						break;
					} finally {
						window.clearTimeout(timeout);
					}
				}
			};
			const ensureDesktop = async () => {
				if (currentState()?.paused) await awake.actAsync({ kind: "resume" });
				if (currentState()?.sessions?.some((s) => !s.endedAt)) return;
				try {
					await start();
				} catch (e) {
					// A safety stop can happen after the last poll. Re-read the daemon's
					// structured pause state rather than interpreting its error wording.
					await cache.cancelQueries({ queryKey: awakeQueryKey });
					const latest = await cache.fetchQuery<AwakeState>({ queryKey: awakeQueryKey, queryFn: fetchAwakeState, staleTime: 0 }).catch(() => undefined);
					if (!latest?.paused) throw e;
					await awake.actAsync({ kind: "resume" });
					await start();
				}
			};
			if (!change.on) {
				// Stop all scopes and pause automatic rules, including pre-upgrade owners.
				// Attempt both releases even if one backend fails.
				const results = await Promise.allSettled([awake.actAsync({ kind: "stop" }), updateMobile(false, false)]);
				for (const result of results) if (result.status === "rejected") throw result.reason;
			} else if (change.lidClosed === false) {
				if (currentLid) {
					// Retire legacy desktop lid owners and replace them with idle-only wake.
					const results = await Promise.allSettled([awake.actAsync({ kind: "stop" }), updateMobile(true, false)]);
					for (const result of results) if (result.status === "rejected") throw result.reason;
					await start();
				} else await updateMobile(true, false);
			} else if (change.lidClosed === true) {
				// Reject a failed lid opt-in before creating or resuming desktop ownership.
				try {
					await updateMobile(true, true);
				} catch (e) {
					if (!change.idleFallback) throw e;
					// Helper setup can fail (launchctl, incompatible helper). The
					// sidebar worked without the helper before, so keep idle wake.
					await ensureDesktop();
					return;
				}
				await ensureDesktop();
				await confirmLid();
			} else {
				await ensureDesktop();
				// Bounded: this request holds the shared scope, so a hung status read
				// must not delay a later Off click. Unknown means not remembered.
				const noBattery = async () => {
					let status = cache.getQueryData<MobileStatus>(mobileStatusQueryKey);
					if (!status && isLatest()) {
						let timeout: number | undefined;
						status = await Promise.race([
							cache.fetchQuery<MobileStatus>({ queryKey: mobileStatusQueryKey }).catch(() => undefined),
							new Promise<undefined>((resolve) => { timeout = window.setTimeout(resolve, 3_000); }),
						]).finally(() => window.clearTimeout(timeout));
					}
					return isLatest() && status?.keepAwake?.hasBattery === false;
				};
				if (change.rememberMobile || (change.rememberIfNoBattery && await noBattery())) await updateMobile(true, false);
			}
		},
	});
	const change = (next: Change) => {
		mutation.mutate(next);
	};
	return {
		on,
		active,
		attention: on && !active && !busy,
		reason: desktopOn ? reason : undefined,
		stopBatteryPercent: awake.state?.settings?.stopBatteryPercent ?? 10,
		lidOn: intent ? intent.on && (intent.lidClosed ?? false) : desktopLid || !!(mobile.data?.keepAwake?.enabled && mobile.data.keepAwake.lidClosed),
		toggle: () => {
			const current = currentState();
			const mobileState = cache.getQueryData<MobileStatus>(mobileStatusQueryKey);
			const requested = current?.sessions?.some((s) => !s.endedAt)
				|| (!current?.paused && current?.rules?.some((r) => r.enabled && !r.suppressed))
				|| current?.active || mobileState?.keepAwake?.enabled || mobileState?.keepAwake?.active;
			const on = !(latestChange()?.on ?? requested);
			// Sidebar and Settings are one switch: where closed-lid wake is
			// supported, turning on here arms the same mode Settings shows.
			// Elsewhere the desktop request ends at every daemon restart. A Mac
			// without a battery needs none of its battery safety stops, so also
			// save the choice where boot restores it.
			change(on && mobileState?.keepAwake?.lidSupported ? { on, lidClosed: true, idleFallback: true } : { on, rememberIfNoBattery: on });
		},
		set: (on: boolean, rememberMobile = false) => change({ on, rememberMobile }),
		setLid: (lidClosed: boolean) => change({ on: true, lidClosed }),
		busy,
		error: intent ? null : lastError,
		supported: awakeCapability(awake.state, "idle")?.available ?? false,
		starting: intent?.on === true,
		stopping: intent?.on === false,
	};
}
