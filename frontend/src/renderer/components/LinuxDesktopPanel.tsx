import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { connectedHost } from "../lib/host-clients";
import { Button } from "./ui/button";

type Control = { human: boolean; agent: boolean };

export function LinuxDesktopPanel({ hostId, sessionId, active }: { hostId: string; sessionId: string; active: boolean }) {
	const { t } = useTranslation();
	const host = connectedHost(hostId);
	const socket = useRef<WebSocket | null>(null);
	const [open, setOpen] = useState(false);
	const [control, setControl] = useState<Control>();
	const [error, setError] = useState<string>();
	const [frame, setFrame] = useState<string>();
	const setup = t("linuxDesktop.setup");
	const base = host?.base;
	const secure = host && /^https:\/\/[\w.-]+\.ts\.net\/?$/i.test(host.url);

	function send(type: string, fields?: object) {
		const ws = socket.current;
		if (ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < 8192) ws.send(JSON.stringify({ type, ...fields }));
	}

	useEffect(() => {
		if (!open || !secure || !base || !active) return;
		const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/v1/session-desktop?session=${encodeURIComponent(sessionId)}`);
		socket.current = ws;
		let pending = false;
		let url: string | undefined;
		let last = Date.now();
		let failure = setup;
		ws.onopen = () => {
			send("start");
			send("status");
		};
		ws.onmessage = ({ data }) => {
			if (socket.current !== ws) return;
			last = Date.now();
			if (data instanceof Blob) {
				if (url) URL.revokeObjectURL(url);
				url = URL.createObjectURL(data);
				setFrame(url);
				pending = false;
				return;
			}
			const state = JSON.parse(data) as Control & { error?: string };
			if (state.error) {
				failure = state.error;
				setError(state.error);
			}
			if (typeof state.human === "boolean") setControl(state);
		};
		ws.onclose = () => {
			setError(failure);
			setOpen(false);
		};
		const timer = window.setInterval(() => {
			if (Date.now() - last > 12000) {
				setError(setup);
				setOpen(false);
			} else if (!pending && ws.readyState === WebSocket.OPEN && !ws.bufferedAmount) {
				pending = true;
				send("frame");
			}
		}, 200);
		const heartbeat = window.setInterval(() => send("status"), 2000);
		const release = () => send("release");
		window.addEventListener("blur", release);
		return () => {
			window.removeEventListener("blur", release);
			window.clearInterval(timer);
			window.clearInterval(heartbeat);
			socket.current = null;
			ws.onclose = ws.onopen = ws.onmessage = null;
			ws.close();
			if (url) URL.revokeObjectURL(url);
			setFrame(undefined);
			setControl(undefined);
		};
	}, [active, base, open, secure, sessionId, setup]);

	function click(event: MouseEvent<HTMLImageElement>, button: number) {
		event.preventDefault();
		if (!control?.human) return;
		event.currentTarget.focus();
		const rect = event.currentTarget.getBoundingClientRect();
		send("click", { x: Math.floor((event.clientX - rect.left) * 1280 / rect.width), y: Math.floor((event.clientY - rect.top) * 720 / rect.height), button });
	}

	function key(event: KeyboardEvent<HTMLImageElement>) {
		if (!control?.human || event.nativeEvent.isComposing || ["Control", "Shift", "Meta", "Alt"].includes(event.key)) return;
		event.preventDefault();
		event.stopPropagation();
		if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
			send("type", { text: event.key });
			return;
		}
		const names: Record<string, string> = { Enter: "Return", Backspace: "BackSpace", " ": "space" };
		const text = [event.ctrlKey || event.metaKey ? "ctrl" : "", event.altKey ? "alt" : "", event.shiftKey ? "shift" : "", names[event.key] ?? event.key.replace(/^Arrow/, "")].filter(Boolean).join("+");
		send("key", { text });
	}

	return (
		<div className="flex h-full flex-col gap-3 overflow-auto p-3 text-body">
			<div className="font-medium">{host?.label} · {t("inspector.desktop")}</div>
			<p className="text-muted-foreground">{t("linuxDesktop.about")}</p>
			{(!secure || error) && <p role="alert" className="text-warning">{error ?? setup}</p>}
			{!open ? (
				<div><Button disabled={!secure} onClick={() => { setError(undefined); setOpen(true); }}>{t("cloudDesktop.startDesktop")}</Button></div>
			) : (
				<>
					<div className="flex flex-wrap items-center gap-2">
						{control ? (
							<>
								<Button variant="secondary" onClick={() => send(control.human ? "release" : "take")}>{t(control.human ? "cloudDesktop.giveBack" : "cloudDesktop.takeControl")}</Button>
								{control.human
									? <Button variant="secondary" onClick={() => send("browser")}>{t("inspector.browser")}</Button>
									: <Button variant="secondary" onClick={() => send(control.agent ? "pause" : "allow")}>{t(control.agent ? "linuxDesktop.pause" : "linuxDesktop.allow")}</Button>}
							</>
						) : <span>{t("cloudDesktop.status.starting")}</span>}
						<Button variant="quiet" onClick={() => { send("stop"); setOpen(false); }}>{t("browser.stop")}</Button>
					</div>
					<p className="text-muted-foreground">{t("cloudDesktop.controlWarning")}</p>
					{frame && <img alt={t("inspector.desktop")} className="w-full shrink-0" draggable={false} onClick={e => click(e, 1)} onContextMenu={e => click(e, 3)} onKeyDown={key} onWheel={e => click(e, e.deltaY < 0 ? 4 : 5)} src={frame} tabIndex={control?.human ? 0 : -1} />}
				</>
			)}
		</div>
	);
}
