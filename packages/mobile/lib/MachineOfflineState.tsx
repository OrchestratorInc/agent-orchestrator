import { useCallback, useState } from "react";
import { isPollRejected } from "./connectionError";
import { MachineRejectedState } from "./MachineRejectedState";
import { useApp } from "./store";
import { Button, EmptyState } from "./ui";

/**
 * What a screen with nothing to show yet says when its machine stopped
 * answering (machineState "offline"). Retry asks that machine again now, as
 * the board's Retry does, so a person who just started it need not wait for
 * the next reconnect attempt. No Retry when no machine is paired. A machine
 * that refused this phone gets the refusal's own state instead: asking again
 * would only spend another attempt toward the daemon's lockout. Screens that
 * gate on a closed connection rather than machineState rely on this.
 */
export function MachineOfflineState({ message }: { message: string }) {
	const app = useApp();
	const { currentHostId, refreshHost } = app;
	const [retrying, setRetrying] = useState(false);
	const retry = useCallback(async () => {
		if (!currentHostId) return;
		setRetrying(true);
		try {
			await refreshHost(currentHostId);
		} catch {
			// The screen's own state says what happened next.
		} finally {
			setRetrying(false);
		}
	}, [currentHostId, refreshHost]);
	if (isPollRejected(app)) return <MachineRejectedState />;
	return (
		<EmptyState
			icon="wifi-off"
			title="Machine offline"
			message={message}
			action={currentHostId ? <Button title="Retry" icon="refresh-cw" variant="secondary" loading={retrying} onPress={() => void retry()} /> : undefined}
		/>
	);
}
