import { useState, type ReactNode } from "react";
import { Mail } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { avatarInitials, teamInitials } from "../../hooks/useTeams";

/** The sign-in photo, or the fallback when it is absent or cannot load. Key it by url, so a new photo starts afresh. */
export function PersonPhoto({ url, fallback }: { url?: string; fallback: ReactNode }) {
	const [broken, setBroken] = useState(false);
	return url && !broken ? (
		<img
			src={url}
			alt=""
			className="size-full rounded-full object-cover"
			referrerPolicy="no-referrer"
			onError={() => setBroken(true)}
		/>
	) : fallback;
}

/**
 * A person: a circle with their photo, else their initials, or a dashed circle with a mail mark
 * while they are only an email with no photo. Teams are rounded squares (TeamTile), so the
 * two read differently without color.
 */
export function PersonAvatar({ name, email, avatarUrl, invited, size = "md", className }: {
	name?: string;
	email?: string;
	avatarUrl?: string;
	invited?: boolean;
	size?: "xs" | "sm" | "md";
	className?: string;
}) {
	const box = size === "xs" ? "size-4 text-nano" : size === "sm" ? "size-5 text-glyph" : "size-6 text-caption";
	if (invited || (!name && email && !avatarUrl)) {
		return (
			<span
				aria-hidden="true"
				className={cn("inline-grid shrink-0 place-items-center rounded-full border border-dashed border-foreground/25 text-muted-foreground", box, className)}
				data-person-avatar="email"
			>
				<Mail className={size === "md" ? "size-icon-xs" : "size-icon-glyph"} />
			</span>
		);
	}
	return (
		<span
			aria-hidden="true"
			className={cn("inline-flex shrink-0 items-center justify-center rounded-full bg-muted font-semibold tracking-[0.01em] text-muted-foreground", box, className)}
			data-person-avatar=""
		>
			<PersonPhoto key={avatarUrl} url={avatarUrl} fallback={avatarInitials(name, email)} />
		</span>
	);
}

/** A team: a rounded square with its initials. `xs` (16px) sits inline with text: a mention chip, an @ menu row. */
export function TeamTile({ name, size = "md", className }: { name: string; size?: "xs" | "sm" | "md" | "lg" | "xl"; className?: string }) {
	const box =
		size === "xs" ? "size-4 rounded-xs text-nano"
		: size === "sm" ? "size-5 rounded-sm text-glyph"
		: size === "lg" ? "size-7 rounded-md text-caption"
		: size === "xl" ? "size-10 rounded-lg text-control"
		: "size-6 rounded-sm text-caption";
	return (
		<span
			aria-hidden="true"
			className={cn("inline-grid shrink-0 place-items-center bg-foreground/[0.11] font-semibold tracking-[0.02em] text-foreground", box, className)}
			data-team-tile=""
		>
			{teamInitials(name)}
		</span>
	);
}
