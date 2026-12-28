import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

/** A project or session link this person can't open: not shared with them, or they aren't signed in. */
export type LinkNoAccess = { kind: "session" | "project"; signedOut: boolean; email?: string };

/**
 * What a plain project or session link says to someone it doesn't open for.
 * The link grants nothing, so they are told who can open it and how to get
 * access, never that it failed.
 */
export function LinkNoAccessDialog({ noAccess, onOpenChange, onSignIn }: {
	noAccess: LinkNoAccess | null;
	onOpenChange: (open: boolean) => void;
	onSignIn: () => void;
}) {
	const { t } = useTranslation();
	const project = noAccess?.kind === "project";
	const signedOut = noAccess?.signedOut ?? false;
	const title = signedOut
		? project ? t("deepLink.noAccess.signInProjectTitle") : t("deepLink.noAccess.signInSessionTitle")
		: project ? t("deepLink.noAccess.projectTitle") : t("deepLink.noAccess.sessionTitle");
	const description = signedOut
		? project ? t("deepLink.noAccess.signInProject") : t("deepLink.noAccess.signInSession")
		: noAccess?.email
			? project ? t("deepLink.noAccess.askProjectAs", { email: noAccess.email }) : t("deepLink.noAccess.askSessionAs", { email: noAccess.email })
			: project ? t("deepLink.noAccess.askProject") : t("deepLink.noAccess.askSession");
	return (
		<Dialog open={noAccess !== null} onOpenChange={onOpenChange}>
			<DialogContent
				data-dialog-layout="confirm"
				data-link-no-access={noAccess?.kind}
				showCloseButton={false}
				className={cn(settingsDialogContentClass, "w-[min(420px,calc(100vw-24px))]")}
			>
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
					<DialogTitle className="settings-dialog-title text-subtitle">{title}</DialogTitle>
					<DialogDescription className="text-control leading-5 text-muted-foreground">{description}</DialogDescription>
				</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
					{signedOut ? (
						<>
							<DialogClose asChild>
								<Button type="button" variant="secondary">{t("confirm.cancel")}</Button>
							</DialogClose>
							<Button type="button" variant="primary" onClick={onSignIn}>{t("deepLink.noAccess.signIn")}</Button>
						</>
					) : (
						<DialogClose asChild>
							<Button type="button" variant="primary">{t("deepLink.noAccess.ok")}</Button>
						</DialogClose>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
