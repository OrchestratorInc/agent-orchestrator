import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, LoaderCircle } from "@/components/app-icons";
import { useCloudCp } from "../hooks/useCloudCp";
import { aoBridge } from "../lib/bridge";
import type { CloudCpSecretScope, CloudCpToolSignIn } from "../lib/cloud-cp/types";
import { describeCloudError } from "../lib/cloud-error-copy";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
	settingsDialogContentClass,
} from "./ui/dialog";
import { Input } from "./ui/input";

const TOOLS = {
	aws: { name: "AWS", page: undefined },
	npm: { name: "npm", page: "https://docs.npmjs.com/creating-and-viewing-access-tokens" },
	stripe: { name: "Stripe", page: "https://dashboard.stripe.com/test/apikeys" },
	supabase: { name: "Supabase", page: "https://supabase.com/dashboard/account/tokens" },
	terraform: { name: "Terraform", page: "https://app.terraform.io/app/settings/tokens" },
	vercel: { name: "Vercel", page: "https://vercel.com/account/settings/tokens" },
} as const;
type Tool = keyof typeof TOOLS;

const isTool = (tool: string): tool is Tool => Object.hasOwn(TOOLS, tool);
export const canSignInToTool = isTool;
export const toolLabel = (tool: string) => (isTool(tool) ? TOOLS[tool].name : tool);

type Audience = "personal" | "project";

export function ToolSignInDialog({ orgId, tool: fixedTool, projectId, audiences, onClose, onSignedIn }: {
	orgId: string;
	tool?: string;
	projectId?: string;
	audiences: readonly Audience[];
	onClose: () => void;
	onSignedIn: () => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const formId = useId();
	const tools = (Object.keys(TOOLS) as Tool[]).filter((tool) => tool !== "aws" || audiences.includes("personal"));
	const [tool, setTool] = useState<Tool>(() => (fixedTool && isTool(fixedTool) ? fixedTool : tools.includes("vercel") ? "vercel" : tools[0]!));
	const [audience, setAudience] = useState<Audience>(audiences[0] ?? "personal");
	const audienceGone = !audiences.includes(audience);
	const shownAudiences: readonly Audience[] = audienceGone ? [audience, ...audiences] : audiences;
	const [token, setToken] = useState("");
	const [expires, setExpires] = useState("");
	const [aws, setAws] = useState({ startUrl: "", region: "", accountId: "", roleName: "" });
	const [signIn, setSignIn] = useState<CloudCpToolSignIn>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const name = TOOLS[tool].name;
	const page = TOOLS[tool].page;

	const submit = async () => {
		if (audienceGone) return;
		if (tool === "aws" ? Object.values(aws).some((value) => value.trim() === "") : token.trim() === "") {
			setError(t(tool === "aws" ? "toolSignIn.awsRequired" : "toolSignIn.tokenRequired"));
			return;
		}
		setBusy(true);
		setError("");
		try {
			if (tool === "aws") {
				setSignIn(await client.startToolSignIn(orgId, {
					tool, aws: { startUrl: aws.startUrl.trim(), region: aws.region.trim(), accountId: aws.accountId.trim(), roleName: aws.roleName.trim() },
				}));
				return;
			}
			const scope: CloudCpSecretScope = audience === "project" && projectId ? { projectId } : "me";
			await client.createToolConnection(orgId, scope, {
				tool, token: token.trim(), ...(expires ? { expiresAt: new Date(`${expires}T23:59:59`).toISOString() } : {}),
			});
			setToken("");
			onSignedIn();
			onClose();
		} catch (caught) {
			setError(describeCloudError(caught, t, t("toolSignIn.failed")).summary);
		} finally {
			setBusy(false);
		}
	};
	const field = (key: keyof typeof aws, placeholder: string) => (
		<Field label={t(`toolSignIn.aws.${key}`)}>
			{(id) => <Input id={id} autoComplete="off" placeholder={placeholder} spellCheck={false} value={aws[key]} onChange={(event) => { setError(""); setAws((current) => ({ ...current, [key]: event.target.value })); }} />}
		</Field>
	);

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent showCloseButton={false} className={settingsDialogContentClass}>
				<div className={settingsDialogHeaderClass}>
					<DialogTitle>{fixedTool ? t("toolSignIn.titleFor", { tool: name }) : t("toolSignIn.title")}</DialogTitle>
					<DialogDescription>{t(tool === "aws" ? "toolSignIn.awsDescription" : "toolSignIn.tokenDescription", { tool: name })}</DialogDescription>
				</div>
				{signIn ? (
					<PendingSignIn
						orgId={orgId}
						started={signIn}
						onConnected={() => { onSignedIn(); onClose(); }}
						onRestart={() => setSignIn(undefined)}
					/>
				) : (
					<form className={settingsDialogBodyClass} id={formId} onSubmit={(event) => { event.preventDefault(); if (!busy) void submit(); }}>
						{fixedTool ? null : (
							<Field label={t("toolSignIn.tool")}>
								{() => (
									<SettingsOptionMenu
										aria-label={t("toolSignIn.tool")}
										menuAlign="start"
										value={tool}
										onChange={(next) => { setError(""); setToken(""); setTool(next); }}
										options={tools.map((value) => ({ value, label: TOOLS[value].name }))}
									/>
								)}
							</Field>
						)}
						{tool === "aws" ? (
							<>
								{field("startUrl", "https://example.awsapps.com/start")}
								{field("region", "us-east-1")}
								{field("accountId", "123456789012")}
								{field("roleName", "ReadOnlyAccess")}
							</>
						) : (
							<>
								{shownAudiences.length > 1 ? (
									<Field label={t("toolSignIn.audience")}>
										{() => (
											<SettingsOptionMenu
												aria-label={t("toolSignIn.audience")}
												menuAlign="start"
												value={audience}
												onChange={(next) => { setError(""); setAudience(next); }}
												options={shownAudiences.map((value) => ({ value, label: t(`toolSignIn.audiences.${value}`), disabled: !audiences.includes(value) }))}
											/>
										)}
									</Field>
								) : null}
								<Field label={t("toolSignIn.token")} hint={tool === "stripe" ? t("toolSignIn.stripeHint") : undefined}>
									{(id) => <Input id={id} autoComplete="new-password" spellCheck={false} type="password" value={token} onChange={(event) => { setError(""); setToken(event.target.value); }} />}
								</Field>
								{page ? (
									<div>
										<Button onClick={() => void aoBridge.app.openExternal(page)} size="sm" type="button" variant="quiet">
											<ExternalLink aria-hidden="true" className="size-icon-sm" />
											{t("toolSignIn.openTokens", { tool: name })}
										</Button>
									</div>
								) : null}
								<Field label={t("toolSignIn.expires")} hint={t("toolSignIn.expiresHint")}>
									{(id) => <Input id={id} type="date" value={expires} onChange={(event) => setExpires(event.target.value)} />}
								</Field>
							</>
						)}
						<p className="text-xs text-warning" role="note">{t(tool === "aws" ? "toolSignIn.awsWarning" : audience === "project" ? "toolSignIn.projectWarning" : "toolSignIn.tokenWarning")}</p>
						{audienceGone ? (
							<p className="text-xs text-destructive" role="alert">
								{audiences.length > 0
									? t("toolSignIn.audienceGone", { audience: t(`toolSignIn.audiences.${audience}`) })
									: t(tool === "aws" ? "toolSignIn.cannotAnswerPersonal" : "toolSignIn.cannotAnswer")}
							</p>
						) : error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
					</form>
				)}
				<div className={settingsDialogFooterClass}>
					<DialogClose asChild>
						<Button disabled={busy} type="button" variant="secondary">{t("confirm.cancel")}</Button>
					</DialogClose>
					{signIn ? null : <Button disabled={busy || audienceGone} form={formId} type="submit" variant="primary">{t(tool === "aws" ? "toolSignIn.continue" : "toolSignIn.signIn")}</Button>}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function PendingSignIn({ orgId, started, onConnected, onRestart }: {
	orgId: string;
	started: CloudCpToolSignIn;
	onConnected: () => void;
	onRestart: () => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const { data: signIn = started, error } = useQuery<CloudCpToolSignIn>({
		queryKey: ["cloud-tool-sign-in", orgId, started.id],
		retry: 2,
		refetchInterval: (query) => (query.state.data ?? started).state === "pending" ? Math.max(2, started.pollSeconds) * 1000 : false,
		queryFn: ({ signal }) => client.getToolSignIn(orgId, started.id, { signal }),
		gcTime: 0,
	});
	const connected = useRef(onConnected);
	useEffect(() => { connected.current = onConnected; });
	useEffect(() => {
		if (signIn.state === "connected") connected.current();
	}, [signIn.state]);
	const ended = signIn.state === "declined" || signIn.state === "expired";
	return (
		<div className={settingsDialogBodyClass}>
			{ended ? (
				<>
					<p className="text-sm text-destructive" role="alert">{t(`toolSignIn.ended.${signIn.state === "declined" ? "declined" : "expired"}`)}</p>
					<div><Button onClick={onRestart} size="sm" type="button" variant="secondary">{t("toolSignIn.tryAgain")}</Button></div>
				</>
			) : (
				<>
					<p className="text-sm text-foreground">{t("toolSignIn.checkCode", { host: URL.canParse(started.verificationUrl) ? new URL(started.verificationUrl).hostname : "AWS" })}</p>
					<p className="select-text font-mono text-lg text-foreground" data-testid="tool-sign-in-code">{started.userCode}</p>
					<div>
						<Button onClick={() => void aoBridge.app.openExternal(started.verificationUrl)} type="button" variant="primary">
							<ExternalLink aria-hidden="true" className="size-icon-sm" />
							{t("toolSignIn.openPage")}
						</Button>
					</div>
					<p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
						<LoaderCircle aria-hidden="true" className="size-icon-sm shrink-0 animate-spin motion-reduce:animate-none" />
						{t("toolSignIn.waiting")}
					</p>
					{error ? (
						<>
							<p className="text-xs text-destructive" role="alert">{describeCloudError(error, t, t("toolSignIn.failed")).summary}</p>
							<div><Button onClick={onRestart} size="sm" type="button" variant="secondary">{t("toolSignIn.tryAgain")}</Button></div>
						</>
					) : null}
				</>
			)}
		</div>
	);
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
	const id = useId();
	return (
		<div className="grid gap-1.5">
			<label className="text-xs leading-none text-muted-foreground" htmlFor={id}>{label}</label>
			{children(id)}
			{hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
		</div>
	);
}
