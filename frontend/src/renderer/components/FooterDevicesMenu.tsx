import { isCancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Check, ChevronLeft, Laptop, Loader2, MoreHorizontal, QrCode, RotateCw, Settings, Smartphone, Tablet, TriangleAlert } from "@/components/app-icons";
import devicesEmptyIphone from "../assets/devices-empty-iphone.webp";
import { fetchPairingCode, mobilePairingCodeQueryKey, PAIRING_CODE_REFRESH_MS } from "../lib/mobile-pairing-code";
import { isExpectedTimeout, markExpectedTimeout } from "../lib/reported-errors";
import { cn } from "../lib/utils";
import { AwakeMenuItem, awakeNeedsAttention, useFooterStayAwake } from "./AwakeControl";
import { NavRowHighlight } from "./NavRowHighlight";
import { fetchMobileStatus, mobileStatusQueryKey, mobileStatusRefetchInterval, qrIsReady, qrValueFor } from "./settings/ConnectMobileContent";
import { fetchDevices, mobileDevicesQueryKey, type MobileDevice } from "./settings/MobileDevicesSection";
import { PairingQr } from "./settings/PairingQr";
import { FOOTER_RAIL_BUTTON_CLASS } from "./SidebarUpdate";
import { Button } from "./ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

/** While the code is on screen, how often to look for the phone that scanned it. */
const PAIR_POLL_MS = 2_000;
const PAIR_STATUS_POLL_MS = 5_000;
/** With the menu shut, how often to refresh the trigger's "a device is connected" dot. */
const IDLE_POLL_MS = 60_000;
/** How long "iPhone connected" stays before the list comes back. */
const PAIRED_HOLD_MS = 2_500;
/** While the code is up, how often to check that it has not expired (as on the Connect mobile page). */
const CODE_EXPIRY_TICK_MS = 30_000;
/** The menu's width less its border (w-64): the code, with its own quiet zone, is drawn edge to edge across it. */
const QR_SIZE = 254;
// A baseline read can be cancelled (a revoke elsewhere) and is read again; past
// this many without a list of its own it counts as failed.
const BASELINE_MAX_READS = 5;
const MAX_LISTED_DEVICES = 3;
// A baseline read that has not answered by then counts as failed, so Try again shows.
const BASELINE_DEADLINE_MS = 10_000;
// An opened menu's list read that has not answered by then is started over once.
const OPEN_READ_DEADLINE_MS = 10_000;

// The menu's own reads give up after this long, so a stalled request ends in an
// error (and Try again) instead of holding the menu, or Settings joining the same
// query, on a request that never answers. Hitting the deadline is an expected
// outcome the menu shows, not a crash, so its TimeoutError is kept out of error
// reports the way expected API errors are.
const REQUEST_DEADLINE_MS = 15_000;
function withDeadline(signal: AbortSignal): AbortSignal {
	if (typeof AbortSignal.any !== "function") return signal;
	const deadline = AbortSignal.timeout(REQUEST_DEADLINE_MS);
	deadline.addEventListener("abort", () => markExpectedTimeout(deadline.reason), { once: true });
	return AbortSignal.any([signal, deadline]);
}

/**
 * A request run under the menu's deadline. A deadline that fires while the body
 * is still being read rejects with a plain AbortError, not the TimeoutError it
 * was given, so the failure is told apart by the signal that ended it: the
 * deadline fired and the caller did not cancel. Either way it still rejects.
 */
async function deadlined<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const bounded = withDeadline(signal);
	try {
		return await run(bounded);
	} catch (error) {
		if (bounded !== signal && bounded.aborted && !signal.aborted) markExpectedTimeout(error);
		throw error;
	}
}

type View = "list" | "pair";
type MobileStatus = Awaited<ReturnType<typeof fetchMobileStatus>>;

/**
 * The sidebar footer's Devices button: the phones and tablets that reach this
 * computer, a way to pair another one, and Stay Awake.
 *
 * Pairing happens in the menu itself. The phone scans the code and redeems it
 * with the daemon; nothing tells the Mac about the scan, so while the code is
 * up the device list is re-read every 2 seconds and a new entry means the
 * phone is in. With the connection off, or for anything beyond the code, the
 * full Connect mobile page in Settings takes over.
 *
 * `onOpenDevicesPage` shows that page. The menu never asks it to pair, which
 * would turn the connection on: that makes a new password, which unpairs every
 * device, and a phone can pair between any check here and the page acting on
 * it. Turning the connection on stays the user's choice there.
 */
/** The same phone under another id: what a re-keyed registration keeps. */
function sameKey(key: readonly unknown[], expected: readonly unknown[]): boolean {
	return key.length === expected.length && key.every((part, i) => part === expected[i]);
}

function sameDevice(a: MobileDevice, b: MobileDevice): boolean {
	return a.kind === b.kind && a.deviceName === b.deviceName && a.platform === b.platform;
}

export function FooterDevicesMenu({
	onOpenDevicesPage,
	tabIndex,
	rail = false,
}: {
	onOpenDevicesPage: () => void;
	tabIndex?: number;
	/** The collapsed sidebar's icon rail: a rail button, and the menu opens to its right. */
	rail?: boolean;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	// Held here, not in the menu row, so a failed toggle is still badged once the menu shuts.
	const stay = useFooterStayAwake();
	const attention = awakeNeedsAttention(stay);
	const [open, setOpen] = useState(false);
	const menuId = useId();
	const [view, setView] = useState<View>("list");
	const [pairedName, setPairedName] = useState<string | null>(null);
	const pairing = open && view === "pair" && pairedName === null;

	// List requests that came back, with a list or an error, whoever started them
	// (this menu, the sidebar's other Devices menu, or Settings). A cancelled one
	// does not count, nor does a cache write (a revoke patching the list): only a
	// fetch's own result, read from the query cache's events, so an answer that
	// leaves the list and its time unchanged still counts. A read that hit the
	// menu's own deadline is no answer either: it keeps the stalled read's Try
	// again rather than turning it into an error that only offers Settings.
	const rosterAnswers = useRef(0);
	const [rosterAnswerTick, setRosterAnswerTick] = useState(0);
	// The connection's status as reads since Connect returned it; undefined until
	// the attempt's own read answers. A cache write (a failed change in Settings
	// restoring an older status) is not a read and does not change it, and a read
	// started before Connect was cancelled when Connect began.
	const [readStatus, setReadStatus] = useState<MobileStatus | undefined>(undefined);
	const statusListening = useRef(false);
	// List requests in the order the shared query started them (whoever ran
	// them), the one running now, and the one whose answer is in the list: a read
	// already under way when the first code went up may or may not have seen a
	// scan of it.
	const rosterStarts = useRef(0);
	const rosterFetchStart = useRef(0);
	const rosterAnsweredStart = useRef(0);
	useEffect(
		() =>
			queryClient.getQueryCache().subscribe((event) => {
				if (event.type !== "updated") return;
				const action = event.action as { type: string; manual?: boolean; error?: unknown; data?: unknown };
				const key = event.query.queryKey;
				const fetched = action.type === "success" && !action.manual;
				if (sameKey(key, mobileStatusQueryKey)) {
					if (fetched && statusListening.current) setReadStatus(action.data as MobileStatus);
					return;
				}
				if (!sameKey(key, mobileDevicesQueryKey)) return;
				// The list query starting a request, whichever menu (or Settings) runs it.
				if (action.type === "fetch") rosterFetchStart.current = ++rosterStarts.current;
				if (fetched) rosterAnsweredStart.current = rosterFetchStart.current;
				const failed = action.type === "error" && !isCancelledError(action.error) && !isExpectedTimeout(action.error);
				if (!fetched && !failed) return;
				rosterAnswers.current++;
				setRosterAnswerTick((tick) => tick + 1);
			}),
		[queryClient],
	);
	const fetchRoster = (signal: AbortSignal) => deadlined(signal, (bounded) => fetchDevices({ signal: bounded }));
	const devices = useQuery({
		queryKey: mobileDevicesQueryKey,
		queryFn: ({ signal }) => fetchRoster(signal),
		refetchInterval: pairing ? PAIR_POLL_MS : IDLE_POLL_MS,
		// The poll and the Try again row already retry, so a failure shows at once.
		retry: false,
	});
	const status = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: ({ signal }) => deadlined(signal, (bounded) => fetchMobileStatus({ signal: bounded })),
		enabled: open,
		// A failure shows at once with Try again, as the list and code do.
		retry: false,
		// Quickly through the connection's startup, as on the Connect mobile page,
		// then slower while the code is up: a revoke rotates the password, which
		// kills the code even when no device left the list.
		refetchInterval: (q) => (pairing ? mobileStatusRefetchInterval(q.state.data) || PAIR_STATUS_POLL_MS : false),
	});
	// Only a status read since Connect was chosen decides: a cached "off" may be
	// stale (the connection turned on elsewhere), and the code would then be
	// drawn here after all. Open in Settings stays offered while it is read.
	const statusFresh = readStatus !== undefined;
	const enabled = readStatus?.enabled === true;
	// The daemon makes a code whenever the connection is on, and keeps only a
	// few: one made with no address to put beside it is never shown, and can push
	// out a code someone is about to scan. So a code is asked for only once a read
	// since Connect says the connection is on with an address to offer.
	const canShowCode = enabled && Boolean(readStatus?.endpoints?.[0]);
	const code = useQuery({
		queryKey: mobilePairingCodeQueryKey,
		queryFn: ({ signal }) => deadlined(signal, (bounded) => fetchPairingCode({ signal: bounded })),
		enabled: pairing && canShowCode,
		refetchInterval: PAIRING_CODE_REFRESH_MS,
		// A hidden window still swaps the code before it expires.
		refetchIntervalInBackground: true,
		staleTime: PAIRING_CODE_REFRESH_MS,
		// The Generate row is the retry, so a failure shows it at once.
		retry: false,
	});
	// A hidden window or a sleeping Mac can outlive a code, so while it is up its
	// expiry is checked every 30 seconds and an expired one is fetched again.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!pairing) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), CODE_EXPIRY_TICK_MS);
		return () => clearInterval(timer);
	}, [pairing]);
	// The 30-second tick can lag the deadline, and the daemon refuses a scan the
	// moment a code expires: re-read the clock at the deadline itself, and when
	// the window comes back from hiding or sleep.
	const codeExpiresAt = code.data?.expiresAt;
	useEffect(() => {
		if (!pairing || codeExpiresAt === undefined) return;
		const tick = () => setNow(Date.now());
		const timer = setTimeout(tick, Math.max(0, codeExpiresAt - Date.now()));
		window.addEventListener("focus", tick);
		document.addEventListener("visibilitychange", tick);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("focus", tick);
			document.removeEventListener("visibilitychange", tick);
		};
	}, [pairing, codeExpiresAt]);
	const codeExpired = code.data !== undefined && now >= code.data.expiresAt;
	useEffect(() => {
		if (codeExpired) void queryClient.invalidateQueries({ queryKey: mobilePairingCodeQueryKey });
	}, [codeExpired, queryClient]);

	// Sorted by id, as in Settings: the daemon puts the most recently seen first,
	// which can swap two connected devices on any refresh while the menu is read.
	const listed = (devices.data ?? []).filter((device) => device.kind !== "account").sort((a, b) => a.id.localeCompare(b.id));
	const anyLive = listed.some((device) => device.live);
	const shownDevices = devicesToShow(listed);

	// The devices present when the code went up; a new one is the phone that
	// scanned it. They come from a list read after pairing started (a cached one
	// can miss a device paired elsewhere in the last minute), and the code stays
	// hidden until they are known, so nothing can be scanned before the baseline exists.
	const known = useRef<Map<string, MobileDevice> | null>(null);
	// A code has been on screen in this attempt. Before the first one, nothing can
	// have scanned, so arrivals join the baseline; after it, one arriving while a
	// replacement code is made may be the scan of the code just taken down.
	const qrSeen = useRef(false);
	// How many list requests had started when the first code went up.
	const qrBoundary = useRef(0);
	// The list's failed-read count when Connect was chosen: failures after it are
	// told apart by count, not by clock time, which can move backwards.
	const pairErrorCount = useRef(0);
	// The read an opened menu starts, so a cached empty list waits for it.
	const openRead = useRef(0);
	const [openReading, setOpenReading] = useState(false);
	// Each attempt's baseline read; a newer attempt or leaving the code drops it.
	const baselineAttempt = useRef(0);
	const [baselineReady, setBaselineReady] = useState(false);
	// The signal of the baseline's request while it runs. A newer read that
	// replaces it aborts this signal, so an unaborted one is still the attempt's.
	const baselineRequest = useRef<AbortSignal | null>(null);
	// Ends the current attempt. Its request is cancelled too while it is still the
	// running one, so a stalled request cannot hold a reopened menu on loading.
	const dropBaseline = () => {
		baselineAttempt.current++;
		const request = baselineRequest.current;
		baselineRequest.current = null;
		if (request && !request.aborted) void queryClient.cancelQueries({ queryKey: mobileDevicesQueryKey });
	};
	// An unmounted menu (Settings opened, the sidebar swapped) drops its baseline read.
	useEffect(() => () => dropBaseline(), []); // eslint-disable-line react-hooks/exhaustive-deps -- unmount only; it reads refs
	// The attempt's baseline read failed. A later poll can succeed and clear the
	// query's error without giving a baseline, so this holds the failure and its
	// Try again until a read for an attempt succeeds, through any retry that is
	// still running or has stalled.
	const [baselineFailed, setBaselineFailed] = useState(false);
	// A baseline read is in flight; Try again shows it is working while it is.
	const [baselineReading, setBaselineReading] = useState(false);
	// The baseline is the list a read started for this attempt returns, not
	// whatever the cache holds next: a revoke elsewhere patches the cached list
	// and cancels the read, and a phone paired before Connect would then arrive
	// with the replacement read looking like the scan. A cancelled read
	// resolves with the cached list (the query reverts to it), so only a list
	// this read itself fetched counts; otherwise it reads again. A failed read
	// is offered again.
	const takeBaseline = () => {
		const attempt = ++baselineAttempt.current;
		known.current = null;
		qrSeen.current = false;
		setBaselineReady(false);
		// A retry keeps the failure (and Try again, which starts it over if this
		// read stalls) until the read succeeds.
		setBaselineReading(true);
		// A stalled read would otherwise wait forever: past the deadline the attempt
		// is dropped (its read cancelled, which aborts the request) and fails.
		setTimeout(() => {
			if (baselineAttempt.current !== attempt || known.current !== null) return;
			dropBaseline();
			setBaselineReading(false);
			setBaselineFailed(true);
		}, BASELINE_DEADLINE_MS);
		let tries = 0;
		const read = async (): Promise<void> => {
			// Left (closed, Back, unmounted) or replaced by a newer attempt: stop.
			if (baselineAttempt.current !== attempt) return;
			// Reads that keep coming back without a list of their own (cancelled
			// again and again) give up as a failure, which Try again restarts.
			if (++tries > BASELINE_MAX_READS) {
				setBaselineReading(false);
				setBaselineFailed(true);
				return;
			}
			// fetchQuery decides freshness by the wall clock: after the clock moves
			// back, a cached list looks fresh and is answered without a read, which
			// would loop here. Marking it stale first makes this a real read.
			await queryClient.invalidateQueries({ queryKey: mobileDevicesQueryKey, refetchType: "none" });
			if (baselineAttempt.current !== attempt) return;
			let fetched: MobileDevice[] | undefined;
			let readSignal: AbortSignal | undefined;
			try {
				await queryClient.fetchQuery({
					queryKey: mobileDevicesQueryKey,
					queryFn: async ({ signal }) => {
						readSignal = signal;
						if (baselineAttempt.current === attempt) baselineRequest.current = signal;
						try {
							return (fetched = await fetchRoster(signal));
						} finally {
							if (baselineRequest.current === signal) baselineRequest.current = null;
						}
					},
					staleTime: 0,
				});
			} catch (error) {
				if (baselineAttempt.current !== attempt) return;
				if (isCancelledError(error)) return read();
				setBaselineReading(false);
				setBaselineFailed(true);
				return;
			}
			if (baselineAttempt.current !== attempt) return;
			// Cancelled (even after its list came back: the query reverts and a
			// revoke patches the cache behind it), or joined a read started before
			// this one: read again.
			if (fetched === undefined || readSignal?.aborted) return read();
			known.current = new Map(fetched.map((device) => [device.id, device]));
			setBaselineReading(false);
			setBaselineFailed(false);
			setBaselineReady(true);
		};
		// A read already in flight began before now and can miss a device paired
		// since, and fetchQuery would join it: cancel it so the baseline comes
		// from a read that starts now.
		void queryClient.cancelQueries({ queryKey: mobileDevicesQueryKey }).then(read);
	};
	useEffect(() => {
		if (!pairing) {
			dropBaseline();
			qrSeen.current = false;
			qrBoundary.current = 0;
			statusListening.current = false;
			setReadStatus(undefined);
			known.current = null;
			setBaselineReady(false);
			setBaselineFailed(false);
			setBaselineReading(false);
			return;
		}
		const before = known.current;
		if (!devices.data || before === null) return;
		const current = new Map(devices.data.map((device) => [device.id, device]));
		// Until the first code is on screen nothing can have scanned it: a device
		// that pairs meanwhile (with the shared password, say) joins the baseline.
		if (!qrSeen.current) {
			known.current = current;
			return;
		}
		// A read that started before the code went up can be answered after a
		// phone scans it, or show a phone that paired by password before it:
		// nothing says which. A new device in it is claimed by neither; the code
		// may be spent, so go back to the list as it is now, and Connect starts
		// over with a fresh one.
		if (rosterAnsweredStart.current <= qrBoundary.current) {
			const arrived = devices.data.some((device) => device.kind !== "account" && !before.has(device.id));
			if (arrived) {
				known.current = current;
				queryClient.removeQueries({ queryKey: mobilePairingCodeQueryKey });
				setView("list");
				return;
			}
		}
		// A phone already paired can be re-keyed (a legacy phone registering
		// again): its old id leaves as a new one arrives for the same phone. An
		// arrival that matches a departed device is that, not the scan; any other
		// arrival is the scan, even when an unrelated device left at the same time.
		// The account entry leaving (its link revoked) clears no pairing code, so it
		// is not a departure that needs a new one.
		const unmatched = [...before.values()].filter((device) => device.kind !== "account" && !current.has(device.id));
		const departed = unmatched.length;
		let rekeyed = 0;
		const scanned = devices.data.filter((device) => {
			if (device.kind === "account" || before.has(device.id)) return false;
			const match = unmatched.findIndex((gone) => sameDevice(gone, device));
			// A phone that scans a code is listed as a device. A password entry is
			// a phone signing in with the password (a legacy phone registering a new
			// install before its old one leaves), so it is never the scan.
			if (match === -1) return device.kind !== "password";
			unmatched.splice(match, 1);
			rekeyed++;
			return false;
		});
		if (scanned.length === 0 && rekeyed > 0) {
			// A re-key and a scan by another phone of the same name, as one was
			// revoked, look alike: nothing says which. Claim neither; go back to the
			// list, which shows the device as it is now, and Connect starts over.
			known.current = current;
			// Leaving the code: retire it without a refetch, which would make the
			// daemon mint a code nobody sees. Connect fetches a fresh one.
			queryClient.removeQueries({ queryKey: mobilePairingCodeQueryKey });
			setView("list");
			return;
		}
		if (scanned.length === 0) {
			if (departed > 0) {
				known.current = current;
				// A device gone is a revoke, and revoking every device drops unused
				// codes. A re-key match is only a guess (a phone of the same name
				// could have scanned as another was revoked, spending the code), so
				// any change in the list replaces the code without claiming a pairing.
				void queryClient.resetQueries({ queryKey: mobilePairingCodeQueryKey });
			}
			return;
		}
		if (scanned.length > 1) {
			// Two phones in one read (an earlier code redeemed too): nothing says
			// which used this one, so name neither and show the list as it is now.
			known.current = current;
			queryClient.removeQueries({ queryKey: mobilePairingCodeQueryKey });
			setView("list");
			return;
		}
		const added = scanned[0];
		setPairedName(added.deviceName || t("mobile.devices.unnamed"));
		// That code is spent: retire it without a refetch (the code view is
		// leaving), and the next pairing fetches a fresh one.
		queryClient.removeQueries({ queryKey: mobilePairingCodeQueryKey });
		// isFetching settles after every read, so a read returning the same list
		// at the same clock time still counts.
	}, [baselineReady, devices.data, devices.dataUpdatedAt, devices.isFetching, pairing, queryClient, t]);

	// A new connection password drops unused codes too, as on the Connect mobile page.
	// From reads since Connect: a cache write restoring an older status is not a rotation.
	const password = readStatus?.password;
	const codePassword = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!pairing) {
			codePassword.current = undefined;
			return;
		}
		if (password === undefined) return;
		if (codePassword.current !== undefined && codePassword.current !== password) {
			void queryClient.resetQueries({ queryKey: mobilePairingCodeQueryKey });
		}
		codePassword.current = password;
	}, [pairing, password, queryClient]);

	useEffect(() => {
		if (pairedName === null) return;
		const timer = setTimeout(() => {
			setPairedName(null);
			setView("list");
		}, PAIRED_HOLD_MS);
		return () => clearTimeout(timer);
	}, [pairedName]);

	// The open read's deadline, and whether it ran out (twice) with no rows to show.
	const openDeadline = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [listStalled, setListStalled] = useState(false);
	const clearOpenDeadline = () => {
		if (openDeadline.current !== null) clearTimeout(openDeadline.current);
		openDeadline.current = null;
	};
	// An unmounted menu (Settings opened, the sidebar swapped) owns no read: its
	// deadline must not cancel the list read of whatever menu replaced it.
	useEffect(
		() => () => {
			openRead.current++;
			if (openDeadline.current !== null) clearTimeout(openDeadline.current);
			openDeadline.current = null;
		},
		[],
	);
	// The answer count when the open read started.
	const openAnswerMark = useRef(0);
	// Any list request that answers ends the wait, whoever started it; a cancelled
	// read or a cache write does not.
	useEffect(() => {
		if (rosterAnswers.current <= openAnswerMark.current) return;
		setListStalled(false);
		setOpenReading(false);
	}, [rosterAnswerTick]);
	const hasRows = () =>
		(queryClient.getQueryData<MobileDevice[]>(mobileDevicesQueryKey) ?? []).some((device) => device.kind !== "account");
	// The list as it is now, for an opened menu or its Try again. With nothing
	// cached, a refetch joins a read already in flight, which may have stalled:
	// cancel it first so this is a new request (with a list cached, the refetch
	// replaces the running read itself, and cached rows stay up meanwhile). With
	// no rows to show (nothing cached, or a cached empty list) a read that has
	// not answered by the deadline is started over `replacements` more times,
	// then the menu offers Try again.
	const readRoster = (replacements: number) => {
		const id = ++openRead.current;
		clearOpenDeadline();
		setListStalled(false);
		setOpenReading(true);
		const mark = rosterAnswers.current;
		openAnswerMark.current = mark;
		const answered = () => rosterAnswers.current > mark;
		void (async () => {
			if (queryClient.getQueryData(mobileDevicesQueryKey) === undefined) {
				await queryClient.cancelQueries({ queryKey: mobileDevicesQueryKey });
			}
			await devices.refetch();
		})().finally(() => {
			// Cancelled (a revoke elsewhere cancels and replaces the read): keep
			// waiting, with the deadline, for a request that answers.
			if (openRead.current !== id || !answered()) return;
			clearOpenDeadline();
			setOpenReading(false);
		});
		openDeadline.current = setTimeout(() => {
			openDeadline.current = null;
			if (answered() || openRead.current !== id || hasRows()) return;
			if (replacements > 0) readRoster(replacements - 1);
			else setListStalled(true);
		}, OPEN_READ_DEADLINE_MS);
	};

	const onOpenChange = (next: boolean) => {
		setOpen(next);
		// The idle refresh is a minute apart; an opened menu shows the list as it is now.
		// Until that read answers, a cached empty list is not taken as "nothing
		// paired": a phone may have paired elsewhere since.
		if (next) readRoster(1);
		if (!next) {
			openRead.current++;
			clearOpenDeadline();
			setView("list");
			setPairedName(null);
		}
	};

	// The connection is off (Connect chosen before the status came back), or no
	// address can reach this computer: the code can never be drawn here, so hand
	// over to the page, which explains what is missing and offers to turn it on.
	const data = readStatus;
	// A connector being installed reports itself unsupported until it is in: that
	// is an address being set up, so the menu waits for it like any other.
	const unreachable =
		enabled &&
		!data?.endpoints?.[0] &&
		(data?.noPublicTunnel === true ||
			(data?.tunnel?.supported === false && data?.tunnel?.installing !== true) ||
			Boolean(data?.tunnel?.lastError));
	const handOff = view === "pair" && pairedName === null && data !== undefined && statusFresh && (!enabled || unreachable);
	useEffect(() => {
		if (!handOff) return;
		setOpen(false);
		setView("list");
		onOpenDevicesPage();
	}, [handOff, onOpenDevicesPage]);

	const startPairing = (event: Event) => {
		event.preventDefault();
		// Connect's baseline read owns the list from here: the open read's
		// deadline must not cancel it.
		openRead.current++;
		clearOpenDeadline();
		setOpenReading(false);
		setListStalled(false);
		// The status is read again before anything is decided from it. With the
		// connection off, the handoff above opens the Connect mobile page, which
		// explains what it needs and offers to turn the connection on.
		// A status read already under way began before Connect (it may even be
		// Settings' own, with no deadline): cancel it, then read with the menu's
		// deadline, so only answers from now on decide.
		statusListening.current = false;
		setReadStatus(undefined);
		void queryClient.cancelQueries({ queryKey: mobileStatusQueryKey }).then(() => {
			statusListening.current = true;
			void status.refetch();
		});
		// Each attempt gets its own code: one shown before may have been redeemed
		// since, and the daemon refuses a code twice. The list is read again too,
		// so the baseline is taken from now.
		void queryClient.resetQueries({ queryKey: mobilePairingCodeQueryKey });
		pairErrorCount.current = devices.errorUpdateCount;
		takeBaseline();
		setView("pair");
	};

	const qrReady = data !== undefined && qrIsReady({ enabled, endpoints: data.endpoints, tunnel: data.tunnel });
	const codeFailed = code.isError && qrReady && (!code.data || codeExpired);
	// The list read for the baseline failed. The cached list is too old to use,
	// so the code would wait forever: say so and offer the read again.
	// After the baseline, a failing read means a scan cannot be noticed: the
	// code stays up, but the same message and Try again are shown until a read
	// succeeds.
	// isError holds only while the latest finished read failed; a successful one
	// clears it.
	const listFailed = pairing && (baselineFailed || (devices.isError && devices.errorUpdateCount > pairErrorCount.current));
	// Without the connection's status the code is never asked for, so a failed
	// status read is offered again the same way.
	// The latest read failed, with or without an older status still cached.
	const statusFailed = pairing && status.isError;
	const loadFailed = listFailed || statusFailed;
	// Try again is running a baseline read that has not answered yet.
	const baselineRetrying = baselineFailed && baselineReading;
	const codeValue = (() => {
		const pairingCode = code.data && !codeExpired ? code.data.code : "";
		// Only a status read for this attempt gives the address: a cached one may
		// be old (the Mac changed networks), and the phone would try it.
		if (!data || !pairingCode || !baselineReady || !qrReady || !statusFresh) return null;
		return qrValueFor({
			hostId: data.hostId ?? "",
			host: data.endpoints?.[0]?.host ?? "",
			platform: "",
			password: pairingCode,
			endpoints: data.endpoints ?? [],
		});
	})();
	if (codeValue !== null && !qrSeen.current) {
		qrSeen.current = true;
		qrBoundary.current = rosterStarts.current;
	}
	const label = t("devices.title");
	// The warning badge is hidden from screen readers; the button says it instead.
	const triggerDescriptionId = `${menuId}-awake`;
	// The latest read failed, whether or not an older list is still cached.
	const listReadFailed = devices.isError;
	const listError =
		(devices.error as { code?: string } | null)?.code === "DEVICE_REGISTRY_UNAVAILABLE" ? t("mobile.devices.registryUnavailable") : t("devices.loadFailed");
	// The row is not live, and focus may sit on Connect when a read fails, so the
	// failure is also said to screen readers.
	const listErrorRow = (
		<>
			<span className="sr-only" role="status">
				{listError}
			</span>
			<DropdownMenuItem data-devices-error="" onSelect={onOpenDevicesPage}>
				<TriangleAlert aria-hidden="true" className="text-error" />
				<span className="min-w-0 flex-1 whitespace-normal">{listError}</span>
			</DropdownMenuItem>
		</>
	);

	// Each swap of what the menu shows (Connect, Back, the paired note, a retry
	// row coming or going) can unmount the focused row, and the open menu does
	// not take focus back by itself. Focus that fell out of the menu goes to Back
	// while the code is up, else to the menu, so the arrow keys keep working.
	// The first list read swaps the loading row's Connect for the loaded one too,
	// and a refresh can drop the focused device's row, so the roster is part of it.
	const roster = shownDevices.map((device) => device.id).join(",");
	// The loading row: no list yet, or a cached empty one the open read has not confirmed.
	const listLoading = devices.data === undefined || (openReading && listed.length === 0);
	const shown =
		pairedName !== null
			? "paired"
			: view === "pair"
				? // The code arriving drops Open in Settings, and a failure swaps in a retry row.
					`pair:${loadFailed || codeFailed}:${codeValue !== null}`
				: listLoading
					? `loading:${devices.isError}:${listStalled}`
					: `list:${roster}:${listed.length > shownDevices.length}:${listReadFailed}`;
	useEffect(() => {
		const menu = document.querySelector<HTMLElement>(`[data-footer-devices-menu="${menuId}"]`);
		if (!menu || menu.contains(document.activeElement)) return;
		if (document.activeElement && document.activeElement !== document.body) return;
		(shown.startsWith("pair:") ? menu.querySelector<HTMLElement>("[data-devices-back]") : menu)?.focus();
	}, [shown, menuId]);

	return (
		<DropdownMenu open={open} onOpenChange={onOpenChange}>
			<Tooltip>
				<TooltipTrigger asChild>
					<DropdownMenuTrigger asChild>
						{rail ? (
							<Pressable
								aria-label={anyLive ? `${label}, ${t("devices.connected")}` : label}
								aria-describedby={attention ? triggerDescriptionId : undefined}
								className={cn(FOOTER_RAIL_BUTTON_CLASS, "relative")}
								data-telemetry-id="sidebar.devices"
								data-testid="rail-devices-menu"
								tabIndex={tabIndex}
								type="button"
							>
								<NavRowHighlight active={open} />
								<span className="relative z-[1] grid place-items-center [&_svg]:size-icon-md">
									<Smartphone aria-hidden="true" />
								</span>
								{attention ? (
									<TriangleAlert
										aria-hidden="true"
										className="absolute right-1 top-1 z-[1] size-icon-glyph! fill-background text-error"
										data-testid="awake-inactive-indicator"
										strokeWidth={2.5}
									/>
								) : anyLive ? (
									<span aria-hidden="true" className="absolute right-1.5 top-1.5 z-[1] size-1.5 rounded-full bg-status-ready" data-devices-live="" />
								) : null}
							</Pressable>
						) : (
						<Button
							aria-label={anyLive ? `${label}, ${t("devices.connected")}` : label}
								aria-describedby={attention ? triggerDescriptionId : undefined}
							className="relative [&_svg]:size-icon-md"
							data-telemetry-id="sidebar.devices"
							data-testid="footer-devices-menu"
							size="icon-sm"
							tabIndex={tabIndex}
							type="button"
							variant="quiet"
						>
							<Smartphone aria-hidden="true" />
							{attention ? (
								<TriangleAlert
									aria-hidden="true"
									className="absolute -right-0.5 -top-0.5 size-icon-glyph! fill-background text-error"
									data-testid="awake-inactive-indicator"
									strokeWidth={2.5}
								/>
							) : anyLive ? (
								<span aria-hidden="true" className="absolute right-1 top-1 size-1.5 rounded-full bg-status-ready" data-devices-live="" />
							) : null}
						</Button>
						)}
					</DropdownMenuTrigger>
				</TooltipTrigger>
				<TooltipContent side={rail ? "right" : "top"}>{label}</TooltipContent>
			</Tooltip>
			{attention ? <span className="sr-only" id={triggerDescriptionId}>{t("devices.awakeAttention")}</span> : null}
			{/* Keeps its icons: the device kinds and the QR mark name these rows faster than words. */}
			<DropdownMenuContent align="end" className="menu-keeps-icons w-64 max-h-(--radix-dropdown-menu-content-available-height)! overflow-y-auto!" collisionPadding={8} data-footer-devices-menu={menuId} side={rail ? "right" : "top"} sideOffset={8}>
				{pairedName !== null ? (
					<div className="flex flex-col items-center gap-2 px-2 pb-4 pt-5 text-center" data-devices-paired="" role="status">
						<span className="grid size-7 place-items-center rounded-full bg-status-ready/15 text-status-ready">
							<Check aria-hidden="true" className="size-icon-sm" />
						</span>
						<span className="text-sm text-foreground">{t("devices.paired", { name: pairedName })}</span>
					</div>
				) : view === "pair" ? (
					<>
						{/* The code fills the top of the menu edge to edge as a square,
						    like the empty state's render (the menu's corners clip it),
						    with two lines on how to scan it under it. */}
						<div className="-mx-1 -mt-1">
						<div className="relative grid aspect-square w-full place-items-center overflow-hidden border-b border-border bg-white" data-devices-pairing="">
							{codeValue ? (
								// A classic scrollbar can narrow the menu: the canvas fills its
								// square box rather than keeping its drawn size, so the whole code,
								// quiet zone included, stays visible at any width.
								<PairingQr className="[&_canvas]:size-full!" size={QR_SIZE} value={codeValue} />
							) : loadFailed || codeFailed ? (
								// The way to try again is a menu row below, so the keyboard reaches it.
								<TriangleAlert aria-hidden="true" className="size-icon-md text-passive" />
							) : (
								<Loader2 aria-hidden="true" className="size-icon-md animate-spin text-passive" />
							)}
							<span className="sr-only" role="status">{loadFailed ? t("devices.loadFailed") : codeFailed ? t("devices.codeFailed") : codeValue ? t("devices.waiting") : t("devices.preparing")}</span>
						</div>
						</div>
						{/* No separator: the copy and the row under it sit where the empty
						    state's do, so the words don't jump when Connect opens this. */}
						{loadFailed ? (
							<MenuCopy data-devices-scan-copy="" title={t("devices.loadFailed")} />
						) : codeFailed ? (
							<MenuCopy data-devices-scan-copy="" title={t("devices.codeFailed")} />
						) : (
							<MenuCopy body={t("devices.scanBody")} data-devices-scan-copy="" title={t("devices.scanTitle")} />
						)}
						{loadFailed || codeFailed ? (
							// A menu row, not a button: menu content keeps Tab, and arrow keys only move between rows.
							// As on the Connect mobile page, a failed code is offered again with Generate.
							<DropdownMenuItem
								aria-busy={baselineRetrying || undefined}
								data-testid={loadFailed ? "devices-list-retry" : "devices-code-retry"}
								onSelect={(event) => {
									event.preventDefault();
									// Both can fail at once and recover apart: retry each that failed.
									if (codeFailed) void code.refetch();
									if (!loadFailed) return;
									if (statusFailed) void status.refetch();
									// Without a baseline the read must be one started for it.
									if (listFailed) void (baselineReady ? devices.refetch() : takeBaseline());
								}}
							>
								{baselineRetrying ? <Loader2 aria-hidden="true" className="animate-spin" /> : <RotateCw aria-hidden="true" />}
								{loadFailed ? t("devices.retry") : t("mobile.generate")}
							</DropdownMenuItem>
						) : null}
						{!codeValue ? (
							// Getting a code ready can stall (a tunnel that never registers
							// reports no error) or keep failing, so while it is not up the
							// Connect mobile page, which says what is missing, is one row away.
							<DropdownMenuItem
								data-testid="devices-open-settings"
								onSelect={() => {
									setOpen(false);
									setView("list");
									onOpenDevicesPage();
								}}
							>
								<Settings aria-hidden="true" />
								{t("devices.openSettings")}
							</DropdownMenuItem>
						) : null}
						<DropdownMenuItem
							data-devices-back=""
							onSelect={(event) => {
								event.preventDefault();
								setView("list");
							}}
						>
							<ChevronLeft aria-hidden="true" />
							{t("devices.back")}
						</DropdownMenuItem>
					</>
				) : listLoading && listStalled ? (
					// Ahead of an error kept from an earlier read: this read never finished.
					// The read never answered: say so and offer a read that replaces it.
					<>
						<span className="sr-only" role="status">
							{t("devices.loadFailed")}
						</span>
						<DropdownMenuItem
							data-testid="devices-list-reload"
							onSelect={(event) => {
								event.preventDefault();
								readRoster(0);
							}}
						>
							<RotateCw aria-hidden="true" />
							<span className="min-w-0 flex-1 whitespace-normal">
								{t("devices.loadFailed")} · {t("devices.retry")}
							</span>
						</DropdownMenuItem>
						<ConnectRow label={t("devices.connect")} onSelect={startPairing} stay={stay} />
					</>
				) : listReadFailed && listed.length === 0 ? (
					// A failed read is not "nothing paired": say so, and offer the full page.
					// Connect and Stay Awake stay under it, so neither depends on the list.
					<>
						{listErrorRow}
						<ConnectRow label={t("devices.connect")} onSelect={startPairing} stay={stay} />
					</>
				) : listLoading ? (
					<>
						<div className="flex h-8 items-center gap-2 px-2 text-sm text-muted-foreground" data-devices-loading="" role="status">
							<Loader2 aria-hidden="true" className="size-icon-sm animate-spin" />
							{t("mobile.devices.loading")}
						</div>
						<ConnectRow label={t("devices.connect")} onSelect={startPairing} stay={stay} />
					</>
				) : listed.length === 0 ? (
					<>
						{/* A rendered phone, edge to edge across the top of the menu (its
						    corners clip the image), closed off by a border at its foot. */}
						<div className="-mx-1 -mt-1">
							<img
								alt=""
								className="block aspect-[496/360] w-full border-b border-border object-cover"
								data-devices-empty=""
								draggable={false}
								src={devicesEmptyIphone}
							/>
						</div>
						<MenuCopy body={t("devices.emptyBody")} data-devices-empty-copy="" title={t("devices.emptyTitle")} />
						<ConnectRow label={t("devices.connect")} onSelect={startPairing} primary stay={stay} />
					</>
				) : (
					<>
						{/* The last read failed: the rows shown are from before it. */}
						{listReadFailed ? listErrorRow : null}
						{shownDevices.map((device) => <DeviceRow device={device} key={device.id} onSelect={onOpenDevicesPage} t={t} />)}
						{listed.length > shownDevices.length ? (
							<DropdownMenuItem data-testid="devices-more" onSelect={onOpenDevicesPage}>
								<MoreHorizontal aria-hidden="true" />
								{t("devices.more")}
							</DropdownMenuItem>
						) : null}
						<ConnectRow label={t("devices.connectAnother")} onSelect={startPairing} stay={stay} />
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/**
 * A title and one muted line, padded so the ink sits 12px from the image above,
 * the menu's left edge and the row below (the line boxes add the rest).
 */
function MenuCopy({ body, title, ...rest }: { body?: string; title: string } & Record<`data-${string}`, string>) {
	return (
		<div className="px-2 pb-2.5 pt-1.5" {...rest}>
			<p className="text-control font-medium text-foreground">{title}</p>
			{body ? <p className="mt-1 text-xs text-muted-foreground">{body}</p> : null}
		</div>
	);
}

function ConnectRow({ label, onSelect, primary, stay }: {
	label: string;
	onSelect: (event: Event) => void;
	primary?: boolean;
	stay: ReturnType<typeof useFooterStayAwake>;
}) {
	return (
		<>
			<DropdownMenuItem
				className={primary ? "bg-interactive-hover text-foreground [&_svg]:text-foreground" : undefined}
				data-testid="devices-connect"
				onSelect={onSelect}
			>
				<QrCode aria-hidden="true" />
				<span className="truncate">{label}</span>
			</DropdownMenuItem>
			<AwakeMenuItem stay={stay} />
		</>
	);
}

function DeviceRow({ device, onSelect, t }: { device: MobileDevice; onSelect: () => void; t: TFunction }) {
	const Icon = deviceIcon(device);
	const lastSeen = lastSeenTime(device.lastSeenAt);
	return (
		<DropdownMenuItem data-device-row={device.id} onSelect={onSelect}>
			<Icon aria-hidden="true" />
			<span className="flex min-w-0 flex-1 flex-col">
				<span className="truncate">{device.deviceName || t("mobile.devices.unnamed")}</span>
				<span className="truncate text-caption text-muted-foreground">
					{device.live ? t("devices.connected") : lastSeen === null ? t("devices.notConnected") : t("devices.lastSeen", { time: timeAgo(lastSeen, t) })}
				</span>
			</span>
			{device.live ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-status-ready" /> : null}
		</DropdownMenuItem>
	);
}

function devicesToShow(listed: MobileDevice[]): MobileDevice[] {
	const rank = (device: MobileDevice) => (device.live ? Number.MAX_SAFE_INTEGER : (lastSeenTime(device.lastSeenAt) ?? 0));
	const chosen = new Set([...listed].sort((a, b) => rank(b) - rank(a)).slice(0, MAX_LISTED_DEVICES));
	return listed.filter((device) => chosen.has(device));
}

function deviceIcon(device: MobileDevice) {
	const platform = (device.platform ?? "").toLowerCase();
	const name = (device.deviceName ?? "").toLowerCase();
	if (platform === "darwin" || platform === "windows" || platform === "win32" || platform === "linux") return Laptop;
	if (name.includes("ipad") || name.includes("tablet")) return Tablet;
	return Smartphone;
}

/** When the device was last seen, or null when that is not known (no time, or Go's zero time). */
function lastSeenTime(iso: string): number | null {
	const time = Date.parse(iso);
	return Number.isFinite(time) && new Date(time).getUTCFullYear() > 1 ? time : null;
}

function timeAgo(time: number, t: TFunction, now = Date.now()): string {
	const minutes = Math.floor((now - time) / 60_000);
	if (!Number.isFinite(minutes) || minutes < 1) return t("time.justNow");
	if (minutes < 60) return t("time.minutesAgo", { n: minutes });
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return t("time.hoursAgo", { n: hours });
	return t("time.daysAgo", { n: Math.floor(hours / 24) });
}
