import { User } from "@/components/app-icons";
import { useRef, useState, type ChangeEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { paidPlanBadge, useCloudBilling } from "../../hooks/useCloudBilling";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudProfile } from "../../hooks/useCloudProfile";
import { CloudCpError, type CloudCpProfile } from "../../lib/cloud-cp";
import { useCloudSession } from "../../lib/cloud-session";
import { cn } from "../../lib/utils";
import { AccountAvatar, PlanBadge } from "../CloudAccount";
import { EmptyState } from "../EmptyState";
import { PageTopbar, PageTopbarTitle } from "../PageTopbar";
import { DataRetentionSection } from "../settings/DataRetentionSection";
import { SettingsInlineInput, SettingsRow } from "../settings/SettingsRow";
import { SettingsSection } from "../settings/SettingsSection";
import { Button } from "../ui/button";
import { DeleteAccountDialog } from "./DeleteAccountDialog";
import { ProfileConnectors } from "./ProfileConnectors";

type Notice = { kind: "saved" } | { kind: "error"; message: string };

function megabytes(bytes: number): string {
	return String(Math.round((bytes / (1024 * 1024)) * 10) / 10);
}

/** The control plane's own words for a refused change; ours otherwise. */
export function profileError(error: unknown, t: TFunction): string {
	if (!(error instanceof CloudCpError) || error.status === 0) return t("profile.offline");
	if (error.status === 401) return t("profile.signedOut");
	const { maxBytes, maxDimension } = error.details ?? {};
	switch (error.code) {
		case "avatar_too_large":
			return t("profile.pictureTooLarge", { size: megabytes(typeof maxBytes === "number" ? maxBytes : 2 << 20) });
		case "unsupported_avatar_type":
			return t("profile.pictureType");
		case "invalid_avatar":
			return t("profile.pictureInvalid", { size: typeof maxDimension === "number" ? maxDimension : 4096 });
		case "validation_error":
			return t("profile.displayNameInvalid");
		case "account_changed":
			return t("profile.accountChanged");
		case undefined:
			break;
	}
	return t("profile.saveFailed");
}

/**
 * The signed-in person's Cloud profile: their picture, name, email and plan,
 * the accounts they connected, how long their cloud session content is kept, and deleting the account.
 */
export function ProfilePage() {
	const { t } = useTranslation();
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<User className="size-icon-sm" aria-hidden="true" />}>{t("profile.title")}</PageTopbarTitle>} />
			<div className="min-h-0 flex-1 overflow-y-auto">
				<ProfileBody className="mx-auto max-w-2xl gap-8 px-6 py-6" />
			</div>
		</div>
	);
}

export function ProfileBody({ className }: { className?: string }) {
	const { t } = useTranslation();
	const { cloudEnabled } = useCloudGate();
	const { configured, status, signIn } = useCloudSession();
	const profile = useCloudProfile();

	if (!cloudEnabled || !configured || status === "unauthenticated") {
		return (
			<EmptyState
				title={t("profile.signedOutTitle")}
				description={t("profile.signedOutDescription")}
				actions={configured && cloudEnabled ? <Button size="sm" variant="primary" onClick={() => signIn()}>{t("profile.signIn")}</Button> : null}
			/>
		);
	}
	let account;
	if (profile.data) {
		// Keyed by account: a draft name never carries over to another account.
		account = <ProfileAccountSection key={profile.data.id} profile={profile.data} rename={profile.rename} uploadAvatar={profile.uploadAvatar} removeAvatar={profile.removeAvatar} />;
	} else {
		let row;
		if (profile.data === null) row = <SettingsRow label={t("profile.unavailableTitle")} description={t("profile.unavailableDescription")} />;
		else if (profile.isPending || status === "loading") row = <SettingsRow role="status" label={t("common.loading")} />;
		else {
			row = (
				<SettingsRow label={t("profile.loadFailed")}>
					<Button size="sm" variant="secondary" onClick={profile.refetch}>{t("profile.retry")}</Button>
				</SettingsRow>
			);
		}
		account = <SettingsSection title={t("profile.account")} sectionId="profile" grouped>{row}</SettingsSection>;
	}
	// Retention is its own setting, there on a control plane without profiles too.
	return (
		<div className={cn("flex w-full flex-col", className)} data-testid="profile-page">
			{account}
			<ProfileConnectors />
			<DataRetentionSection />
			{profile.data ? <DangerZoneSection /> : null}
		</div>
	);
}

function DangerZoneSection() {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const [deleting, setDeleting] = useState(false);
	const startDeleting = async () => {
		// Leaves a session open behind Settings first, so it can ask to save edited files while the account still can.
		await navigate({ to: "/" });
		setDeleting(true);
	};
	return (
		<>
			<SettingsSection title={t("profile.dangerZone")} sectionId="dangerZone" grouped>
				<SettingsRow label={t("profile.delete.label")} description={t("profile.delete.description")}>
					<Button size="sm" variant="destructive-ghost" onClick={() => void startDeleting()}>
						{t("profile.delete.action")}
					</Button>
				</SettingsRow>
			</SettingsSection>
			<DeleteAccountDialog open={deleting} onOpenChange={setDeleting} />
		</>
	);
}

function ProfileAccountSection({
	profile,
	rename,
	uploadAvatar,
	removeAvatar,
}: {
	profile: CloudCpProfile;
	rename: (name: string | null) => Promise<CloudCpProfile>;
	uploadAvatar: (file: Blob) => Promise<CloudCpProfile>;
	removeAvatar: () => Promise<CloudCpProfile>;
}) {
	const { t } = useTranslation();
	const billing = useCloudBilling();
	const showPlan = billing.offering.selfServeBilling && billing.data !== undefined;
	const plan = paidPlanBadge(billing.data);
	const fileInput = useRef<HTMLInputElement>(null);
	const [name, setName] = useState(profile.displayName);
	// The name last committed, which a rename still waiting in line has not saved yet.
	const committed = useRef({ name: profile.displayName, custom: profile.displayNameCustom });
	// The name the control plane last confirmed, which a failed rename goes back to.
	const saved = useRef(committed.current);
	const renames = useRef(0);
	// Counts typing in the name field, so a settling rename never replaces a newer draft.
	const edits = useRef(0);
	const editName = (value: string) => {
		edits.current += 1;
		setName(value);
	};
	const [busy, setBusy] = useState<"upload" | "remove" | "name" | null>(null);
	const [notice, setNotice] = useState<Notice | null>(null);
	const upload = profile.avatarUpload;
	const maxSize = megabytes(upload.maxBytes);

	const run = async (kind: "upload" | "remove" | "name", action: () => Promise<CloudCpProfile>) => {
		setBusy(kind);
		setNotice(null);
		const nameSave = kind === "name" ? ++renames.current : 0;
		const editsAtSubmit = edits.current;
		const untouched = () => edits.current === editsAtSubmit;
		try {
			const next = await action();
			if (nameSave !== 0) saved.current = { name: next.displayName, custom: next.displayNameCustom };
			// Only the latest name save settles the name; a picture change leaves a draft alone.
			if (nameSave !== 0 && nameSave === renames.current) {
				committed.current = { name: next.displayName, custom: next.displayNameCustom };
				if (untouched()) setName(next.displayName);
			}
			setNotice({ kind: "saved" });
		} catch (error) {
			if (nameSave !== 0 && nameSave === renames.current) {
				committed.current = saved.current;
				if (untouched()) setName(saved.current.name);
			}
			setNotice({ kind: "error", message: profileError(error, t) });
		} finally {
			setBusy(null);
		}
	};

	const commitName = (value: string) => {
		const trimmed = value.trim();
		const last = committed.current;
		if (trimmed === last.name || (trimmed === "" && !last.custom)) {
			setName(last.name);
			return;
		}
		if ([...trimmed].length > 120) {
			setNotice({ kind: "error", message: t("profile.displayNameInvalid") });
			setName(last.name);
			return;
		}
		committed.current = trimmed === ""
			? { name: profile.providerDisplayName || profile.email, custom: false }
			: { name: trimmed, custom: true };
		void run("name", () => rename(trimmed === "" ? null : trimmed));
	};

	const chooseFile = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file) return;
		if (!upload.contentTypes.includes(file.type)) {
			setNotice({ kind: "error", message: t("profile.pictureType") });
			return;
		}
		if (file.size > upload.maxBytes) {
			setNotice({ kind: "error", message: t("profile.pictureTooLarge", { size: maxSize }) });
			return;
		}
		void run("upload", () => uploadAvatar(file));
	};

	const note = notice?.kind === "error"
		? { text: notice.message, role: "alert" as const }
		: notice?.kind === "saved" ? { text: t("profile.saved"), role: "status" as const } : null;

	return (
		<SettingsSection title={t("profile.account")} sectionId="profile" grouped>
			<div className="flex w-full flex-col">
				<SettingsRow
					className="rounded-none"
					leading={<AccountAvatar size="xl" user={{ displayName: profile.displayName, email: profile.email, avatarUrl: profile.avatarUrl ?? undefined }} />}
					label={t("profile.picture")}
					description={upload.enabled ? t("profile.pictureHint", { size: maxSize }) : t("profile.pictureUnavailable")}
				>
					<div className="flex items-center gap-1">
						{profile.avatarSource !== "none" ? (
							<Button size="sm" variant="ghost" loading={busy === "remove"} loadingLabel={t("profile.pictureRemoving")} disabled={busy !== null} onClick={() => void run("remove", removeAvatar)}>
								{t("profile.pictureRemove")}
							</Button>
						) : null}
						{upload.enabled ? (
							<>
								<Button size="sm" variant="secondary" loading={busy === "upload"} loadingLabel={t("profile.pictureUploading")} disabled={busy !== null} onClick={() => fileInput.current?.click()}>
									{profile.avatarSource === "none" ? t("profile.pictureUpload") : t("profile.pictureReplace")}
								</Button>
								<input
									ref={fileInput}
									type="file"
									className="hidden"
									accept={upload.contentTypes.join(",")}
									aria-label={t("profile.picture")}
									data-testid="profile-picture-input"
									onChange={chooseFile}
								/>
							</>
						) : null}
					</div>
				</SettingsRow>
				<SettingsRow
					label={t("profile.displayName")}
					description={profile.displayNameCustom && profile.providerDisplayName
						? t("profile.displayNameHint", { name: profile.providerDisplayName })
						: undefined}
				>
					<SettingsInlineInput
						id="profile-display-name"
						label={t("profile.displayName")}
						value={name}
						onChange={editName}
						onCommit={commitName}
						onCancel={() => setName(committed.current.name)}
						placeholder={profile.providerDisplayName || profile.email}
					/>
				</SettingsRow>
				<SettingsRow label={t("profile.email")} description={t("profile.emailHint")}>
					<span className="settings-row-value" data-testid="profile-email">{profile.email}</span>
				</SettingsRow>
				{showPlan ? (
					<SettingsRow label={t("profile.plan")}>
						{plan ? <PlanBadge plan={plan} /> : <span className="settings-row-value">{t("profile.planFree")}</span>}
					</SettingsRow>
				) : null}
				{note ? (
					<p
						role={note.role}
						className={cn("px-3 pt-0 pb-4 text-xs leading-relaxed", note.role === "alert" ? "text-destructive" : "text-muted-foreground")}
					>
						{note.text}
					</p>
				) : null}
			</div>
		</SettingsSection>
	);
}
