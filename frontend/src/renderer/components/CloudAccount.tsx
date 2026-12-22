import { User } from "@/components/app-icons";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { paidPlanBadge, useCloudBilling } from "../hooks/useCloudBilling";
import { firstName, useCloudProfile } from "../hooks/useCloudProfile";
import { useCloudSession } from "../lib/cloud-session";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { DropdownMenuItem } from "./ui/dropdown-menu";

export interface CloudAccountUser {
	displayName?: string;
	email?: string;
	avatarUrl?: string;
}

/**
 * The signed-in person as Cloud shows them: the profile's name and picture
 * once read (they may have changed either), the sign-in's until then.
 */
export function useCloudAccountUser(): CloudAccountUser | undefined {
	const { session, status } = useCloudSession();
	const profile = useCloudProfile(status === "authenticated").data;
	const user = session?.user;
	if (!user) return undefined;
	if (!profile) return { displayName: user.displayName, email: user.email, avatarUrl: user.avatarUrl };
	return { displayName: profile.displayName, email: profile.email, avatarUrl: profile.avatarUrl ?? undefined };
}

/** The paid plan (Pro, Starter) to show beside the person's name; self-serve billing only. */
export function useCloudPlanBadge(): string | null {
	const billing = useCloudBilling();
	return billing.offering.selfServeBilling ? paidPlanBadge(billing.data) : null;
}

/** The signed-in person's name, falling back to their email. */
export function accountName(user: { displayName?: string; email?: string } | undefined): string {
	const display = user?.displayName?.trim();
	if (display && display !== user?.email) return display;
	return user?.email ?? "Orchestrator Cloud";
}

export function PlanBadge({ plan }: { plan: string }) {
	return (
		<span className="shrink-0 rounded-full bg-status-working px-1.5 text-caption font-medium leading-4 text-white">
			{plan}
		</span>
	);
}

/** Opens the Profile page, closing Settings when it is open over it. */
export function useOpenProfile() {
	const navigate = useNavigate();
	const leaveSettings = useUiStore((state) => state.leaveSettings);
	return () => {
		leaveSettings();
		void navigate({ to: "/profile" });
	};
}

/**
 * The account menu's header: picture, first name, plan and the signed-in
 * email. It is the menu's way to the Profile page.
 */
export function CloudAccountMenuHeader() {
	const { t } = useTranslation();
	const user = useCloudAccountUser();
	const plan = useCloudPlanBadge();
	const openProfile = useOpenProfile();
	const email = useCloudSession().session?.user.email;
	return (
		<DropdownMenuItem data-telemetry-id="sidebar.profile" aria-label={t("profile.open")} onSelect={openProfile}>
			<AccountAvatar size="lg" user={user} />
			<span className="flex min-w-0 flex-1 flex-col leading-tight">
				<span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
					<span className="truncate">{firstName(accountName(user))}</span>
					{plan ? <PlanBadge plan={plan} /> : null}
				</span>
				{email ? <span className="truncate text-caption text-muted-foreground" data-testid="account-menu-email">{email}</span> : null}
			</span>
		</DropdownMenuItem>
	);
}

// Every account avatar shows the same picture, so one that loads tells the
// others to retry a load that failed: the footer's avatar lives as long as the
// window, and opening the account menu draws the picture again.
const accountAvatarLoads = new EventTarget();

type AvatarSize = "md" | "sm" | "lg" | "xl";

const AVATAR_SIZES: Record<AvatarSize, string> = {
	md: "size-icon-sm",
	sm: "size-5",
	lg: "size-6",
	xl: "size-14",
};

/**
 * The person's picture over their initials, which stay while the picture
 * loads and when it cannot. A failed load is retried when the network comes
 * back or another copy of the picture loads.
 */
export function AccountAvatar({ size = "md", user }: { size?: AvatarSize; user: CloudAccountUser | undefined }) {
	const url = user?.avatarUrl;
	const [loadedUrl, setLoadedUrl] = useState<string>();
	const [failedUrl, setFailedUrl] = useState<string>();
	useEffect(() => {
		if (!failedUrl) return;
		const retry = () => setFailedUrl(undefined);
		window.addEventListener("online", retry);
		accountAvatarLoads.addEventListener(failedUrl, retry);
		return () => {
			window.removeEventListener("online", retry);
			accountAvatarLoads.removeEventListener(failedUrl, retry);
		};
	}, [failedUrl]);
	const sizeClass = AVATAR_SIZES[size];
	const showImage = Boolean(url) && failedUrl !== url;
	const loaded = showImage && loadedUrl === url;
	const markLoaded = (loadedSrc: string) => {
		setLoadedUrl(loadedSrc);
		accountAvatarLoads.dispatchEvent(new Event(loadedSrc));
	};
	const image = showImage && url ? (
		<img
			key={url}
			src={url}
			alt=""
			aria-hidden="true"
			referrerPolicy="no-referrer"
			className={cn(sizeClass, "shrink-0 rounded-full object-cover", !loaded && "invisible absolute inset-0")}
			onLoad={() => markLoaded(url)}
			onError={() => {
				setLoadedUrl(undefined);
				setFailedUrl(url);
			}}
			// A cached picture can finish before React attaches onLoad.
			ref={(node) => {
				if (node?.complete && node.naturalWidth > 0 && loadedUrl !== url) markLoaded(url);
			}}
		/>
	) : null;
	return (
		<span className="relative inline-grid shrink-0 place-items-center">
			{loaded ? null : <AccountInitials sizeClass={sizeClass} size={size} user={user} />}
			{image}
		</span>
	);
}

function AccountInitials({ size, sizeClass, user }: { size: AvatarSize; sizeClass: string; user: CloudAccountUser | undefined }) {
	const source = accountName(user);
	const initials = source.includes("@")
		? source.charAt(0).toUpperCase()
		: source.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part.charAt(0).toUpperCase()).join("");
	if (!initials) {
		return size === "lg" || size === "xl" ? (
			<span aria-hidden="true" className={cn(sizeClass, "grid shrink-0 place-items-center rounded-full bg-raised text-settings-label [&_svg]:size-icon-sm")}>
				<User />
			</span>
		) : <User aria-hidden="true" />;
	}
	return (
		<span
			aria-hidden="true"
			className={cn(
				sizeClass,
				"grid shrink-0 place-items-center rounded-full bg-raised font-medium leading-none text-settings-label",
				size === "xl" ? "text-subtitle" : "text-caption",
			)}
		>
			{initials}
		</span>
	);
}
