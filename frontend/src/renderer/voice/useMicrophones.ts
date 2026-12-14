import { useCallback, useEffect, useState } from "react";
import { listMicrophones, type MicrophoneOption } from "../../shared/voice-microphones";

export type MicrophonePermission = "unknown" | "granted" | "denied";

type MediaDeviceInfoLike = { deviceId: string; kind: string; label: string };

function audioInputs(devices: readonly MediaDeviceInfoLike[]): MicrophoneOption[] {
	return listMicrophones(
		devices
			.filter((device) => device.kind === "audioinput")
			.map((device) => ({ deviceId: device.deviceId, label: device.label })),
	);
}

/**
 * The machine's microphones, for the Settings picker. Labels stay blank until
 * microphone permission is granted, so this exposes `requestAccess`, which opens
 * the microphone for a moment (and closes it) just to unlock the names.
 */
export function useMicrophones() {
	const [microphones, setMicrophones] = useState<MicrophoneOption[]>([]);
	const [permission, setPermission] = useState<MicrophonePermission>("unknown");

	const refresh = useCallback(async () => {
		if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return;
		const devices = await navigator.mediaDevices.enumerateDevices();
		setMicrophones(audioInputs(devices));
	}, []);

	const requestAccess = useCallback(async () => {
		if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return false;
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			for (const track of stream.getTracks()) track.stop();
			setPermission("granted");
			await refresh();
			return true;
		} catch {
			setPermission("denied");
			return false;
		}
	}, [refresh]);

	useEffect(() => {
		void refresh();
		if (typeof navigator === "undefined" || !navigator.mediaDevices?.addEventListener) return;
		const listener = () => void refresh();
		navigator.mediaDevices.addEventListener("devicechange", listener);
		return () => navigator.mediaDevices.removeEventListener("devicechange", listener);
	}, [refresh]);

	return { microphones, permission, refresh, requestAccess };
}
