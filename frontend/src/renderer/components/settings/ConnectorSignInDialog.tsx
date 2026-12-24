import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Check, Loader2 } from "@/components/app-icons";
import { agentMcpApi } from "../../hooks/useAgentMcpServers";
import { connectorsApi, connectorsQueryKey, type Connector } from "../../hooks/useConnectors";
import { aoBridge } from "../../lib/bridge";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogHeaderClass,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

function refusal(connector: Connector | undefined): string | undefined {
	return connector && !connector.signedIn && connector.statusDetail?.step === "sign-in" ? connector.statusDetail.error : undefined;
}

function openPage(url: string) {
	void Promise.resolve().then(() => aoBridge.app.openExternal(url)).catch(() => undefined);
}

export function ConnectorSignInDialog({ connector, hostId, own, agentId, blocked, portalContainer, onClose }: {
	connector: Pick<Connector, "id" | "name" | "signedIn">;
	hostId?: string;
	own?: { sessionId: string; ready: boolean; refused?: string };
	agentId?: string;
	/** The chat is changing controllers, so nothing may be started or finished yet. */
	blocked?: boolean;
	portalContainer?: HTMLElement | null;
	onClose: (signedIn: boolean) => void;
}) {
	const { t } = useTranslation();
	const [address, setAddress] = useState("");
	const [copied, setCopied] = useState(false);
	const started = useRef(false);
	const closed = useRef(false);
	const queryClient = useQueryClient();
	const liveKey = [...connectorsQueryKey, connector.id];
	const ownRefused = own?.refused;
	const latestRefusal = useRef(ownRefused);
	latestRefusal.current = ownRefused;
	const [staleRefusal, setStaleRefusal] = useState<string>();
	useEffect(() => {
		if (!ownRefused) setStaleRefusal(undefined);
	}, [ownRefused]);

	const start = useMutation({
		mutationFn: (): Promise<{ id?: string; authorizationUrl?: string; callbackUrl?: string; needsAddress?: boolean; error?: string; connector?: Pick<Connector, "signedIn"> }> =>
			agentId ? agentMcpApi.startSignIn(agentId, connector.id, hostId)
				: own ? connectorsApi.startOwnSignIn(own.sessionId, connector.id, hostId) : connectorsApi.startSignIn(connector.id, hostId),
		onMutate: () => {
			setStaleRefusal(latestRefusal.current);
			void queryClient.resetQueries({ queryKey: liveKey });
		},
		onSuccess: (result) => {
			if (closed.current) {
				if (agentId && result.id) void agentMcpApi.cancelSignIn(agentId, result.id, hostId).catch(() => undefined);
				return;
			}
			if (result.authorizationUrl) openPage(result.authorizationUrl);
		},
	});
	const finish = useMutation({
		mutationFn: (): Promise<{ needsAddress?: boolean; error?: string } | undefined> =>
			agentId ? agentMcpApi.finishSignIn(agentId, start.data?.id ?? "", address.trim(), hostId)
				: own ? connectorsApi.finishOwnSignIn(own.sessionId, connector.id, address.trim(), hostId).then(() => undefined) : connectorsApi.finishSignIn(connector.id, address.trim(), hostId).then(() => undefined),
	});
	const startSignIn = start.mutate;
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		startSignIn();
	}, [startSignIn]);

	const page = start.data?.authorizationUrl;
	const live = useQuery({
		queryKey: liveKey,
		queryFn: () => connectorsApi.get(connector.id, hostId),
		enabled: !own && !agentId && Boolean(page) && !finish.isSuccess,
		refetchInterval: (query) => (query.state.data?.signedIn || refusal(query.state.data) ? false : 2000),
	});
	const agentSignIn = useQuery({
		queryKey: ["agent-mcp-sign-in", agentId, start.data?.id],
		queryFn: () => agentMcpApi.signInState(agentId ?? "", start.data?.id ?? "", hostId),
		enabled: Boolean(agentId && start.data?.id),
		refetchInterval: (query) => (query.state.data?.needsAddress === false ? false : 2000),
		refetchIntervalInBackground: true,
		retry: false,
	});
	const agentState = [finish.data, agentSignIn.data, start.data].find((state) => state?.needsAddress === false);
	const agentFinished = Boolean(agentState);
	const refused = (agentId ? (agentState ? agentState.error || undefined : agentSignIn.error?.message) : own ? (ownRefused !== staleRefusal ? ownRefused : undefined) : refusal(live.data)) || start.error?.message || undefined;
	const done = agentId ? !refused && agentFinished : finish.isSuccess || Boolean(own?.ready) || (start.isSuccess && (!page || Boolean(live.data?.signedIn)));
	const pending = useRef<{ id?: string; done: boolean }>({ done: false });
	pending.current = { id: start.data?.id, done };
	useEffect(() => {
		closed.current = false;
		return () => {
			if (closed.current) return;
			closed.current = true;
			if (agentId && pending.current.id && !pending.current.done) void agentMcpApi.cancelSignIn(agentId, pending.current.id, hostId).catch(() => undefined);
		};
	}, [agentId, hostId]);
	const close = () => {
		closed.current = true;
		if (agentId && start.data?.id && !done) void agentMcpApi.cancelSignIn(agentId, start.data.id, hostId).catch(() => undefined);
		onClose(done);
	};
	const error = start.error ?? finish.error;

	return (
		<Dialog open onOpenChange={(open) => { if (!open) close(); }}>
			<DialogContent portalContainer={portalContainer} showCloseButton={false} className={cn(settingsDialogContentClass, "w-[min(480px,calc(100vw-24px))]")} data-connector-sign-in aria-describedby={undefined}>
				<DialogClose asChild>
					<CloseButton floating aria-label={t("confirm.close")} />
				</DialogClose>
				<div className={cn(settingsDialogHeaderClass, "border-b-0 pb-0 pr-12")}>
					<DialogTitle className="settings-dialog-title text-base">{t("settings.connectors.signInDialog.title", { name: connector.name })}</DialogTitle>
				</div>
				<div className={cn(settingsDialogBodyClass, "gap-3")}>
					{done ? (
						<>
							<p className="flex items-center gap-2 text-sm text-settings-label" role="status">
								<Check className="size-icon-md text-success" aria-hidden="true" />
								{t(start.isSuccess && !page && !connector.signedIn && !start.data.connector?.signedIn ? "settings.connectors.signInDialog.notNeeded" : "settings.connectors.signInDialog.done")}
							</p>
							<Button type="button" variant="primary" className="self-end" onClick={close}>{t("settings.connectors.signInDialog.close")}</Button>
						</>
					) : start.isPending ? (
						<p className="flex items-center gap-2 text-sm text-settings-muted" role="status">
							<Loader2 className="size-icon-md animate-spin" aria-hidden="true" />
							{t("settings.connectors.signInDialog.starting")}
						</p>
					) : refused ? (
						<>
							<p role="alert" className="text-caption leading-4 text-error">{refused}</p>
							<Button type="button" variant="secondary" size="sm" className="self-start" disabled={blocked} onClick={() => { finish.reset(); startSignIn(); }}>
								{t("settings.connectors.signInDialog.again")}
							</Button>
						</>
					) : !page ? null : (
						<>
							<p className="flex items-center gap-2 text-sm text-settings-label" role="status">
								<Loader2 className="size-icon-md animate-spin text-settings-muted" aria-hidden="true" />
								{t("settings.connectors.signInDialog.waiting")}
							</p>
							<div className="flex flex-wrap gap-2">
								<Button type="button" variant="secondary" size="sm" onClick={() => openPage(page)}>
									{t("settings.connectors.signInDialog.openAgain")}
								</Button>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									onClick={() => void navigator.clipboard.writeText(page).then(() => setCopied(true))}
								>
									{t(copied ? "settings.connectors.signInDialog.copied" : "settings.connectors.signInDialog.copyLink")}
								</Button>
							</div>
							<form
								className="flex flex-col gap-1.5"
								onSubmit={(event) => {
									event.preventDefault();
									if (address.trim() && !blocked) finish.mutate();
								}}
							>
								<Label htmlFor="connector-callback-address" className="text-control font-medium text-settings-label">
									{t("settings.connectors.signInDialog.pasteLabel")}
								</Label>
								<div className="flex gap-2">
									<Input
										id="connector-callback-address"
										className="min-w-0 flex-1 font-mono text-xs"
										value={address}
										placeholder={start.data?.callbackUrl}
										onChange={(event) => setAddress(event.target.value)}
									/>
									<Button type="submit" variant="secondary" disabled={blocked || !address.trim() || finish.isPending}>
										{t("settings.connectors.signInDialog.finish")}
									</Button>
								</div>
							</form>
						</>
					)}
					{error && !done && !refused ? <p role="alert" className="text-caption leading-4 text-error">{error.message}</p> : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}
