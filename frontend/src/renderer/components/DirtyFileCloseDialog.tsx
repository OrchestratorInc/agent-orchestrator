import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { describeCloudError, type CloudErrorCopy } from "../lib/cloud-error-copy";
import { CloudErrorDetails } from "./CloudErrorDetails";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

/** What the person was doing when unsaved files stopped them: closing one tab, leaving the session, or quitting AO. */
export type DirtyFileIntent = "close" | "leave" | "quit";

const TITLE_KEY = {
	close: "files.closeDirtyTitle",
	leave: "files.leaveDirtyTitle",
	quit: "files.quitDirtyTitle",
} as const satisfies Record<DirtyFileIntent, string>;

// Save, Discard or Cancel for edited Cloud files. Same frame as ConfirmDialog,
// with a third action. Cancel takes focus first, so a repeated ⌘W or Return
// from the control that opened it can never throw the edits away.
export function DirtyFileCloseDialog({ paths, intent = "close", onCancel, onDiscard, onSave }: {
	/** The edited files, by the path shown on their tabs. */
	paths: readonly string[];
	intent?: DirtyFileIntent;
	onCancel: () => void;
	onDiscard: () => void;
	/** Saves every file; resolves true, or the failure that kept a file unsaved. */
	onSave: () => Promise<true | CloudErrorCopy>;
}) {
	const { t } = useTranslation();
	const [saving, setSaving] = useState(false);
	const [failure, setFailure] = useState<CloudErrorCopy | null>(null);
	const savingRef = useRef(false);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const restoreFocus = useRestoreFocusOnClose(true);
	const many = paths.length > 1;
	return <Dialog open onOpenChange={(open) => { if (!open && !savingRef.current) onCancel(); }}>
		<DialogContent
			aria-busy={saving || undefined}
			data-dialog-layout="confirm"
			showCloseButton={false}
			className={cn(settingsDialogContentClass, "w-[min(440px,calc(100vw-24px))]")}
			onOpenAutoFocus={(event) => {
				event.preventDefault();
				cancelRef.current?.focus();
			}}
			onCloseAutoFocus={restoreFocus}
			onEscapeKeyDown={(event) => { if (savingRef.current) event.preventDefault(); }}
			onInteractOutside={(event) => { if (savingRef.current) event.preventDefault(); }}>
			<div data-slot="dialog-header" className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
				<DialogTitle className="settings-dialog-title text-base">{t(TITLE_KEY[intent])}</DialogTitle>
				<DialogDescription className="text-control leading-5 text-settings-muted">
					{many ? t("files.dirtyBodyMany", { count: paths.length }) : t("files.closeDirtyBody", { path: paths[0] ?? "" })}
				</DialogDescription>
			</div>
			{many || failure ? (
				<div data-slot="dialog-body" className={cn(settingsDialogBodyClass, "gap-2 px-5 pt-0 pb-3")}>
					{many ? (
						<ul className="flex flex-col gap-0.5 font-mono text-caption text-settings-muted" data-testid="dirty-file-list">
							{paths.map((path) => <li className="truncate" key={path} title={path}>{path}</li>)}
						</ul>
					) : null}
					{failure ? (
						<div role="alert" className="flex flex-col gap-1 text-caption leading-4 text-error">
							<p>{failure.summary}</p>
							<CloudErrorDetails detail={failure.detail} />
						</div>
					) : null}
				</div>
			) : null}
			<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
				<Button ref={cancelRef} type="button" variant="secondary" disabled={saving} onClick={onCancel}>{t("confirm.cancel")}</Button>
				<Button type="button" variant="destructive-ghost" disabled={saving} onClick={onDiscard}>{t("files.discardChanges")}</Button>
				<Button type="button" variant="primary" disabled={saving} onClick={async () => {
					if (savingRef.current) return;
					savingRef.current = true;
					setSaving(true);
					setFailure(null);
					try {
						const result = await onSave();
						if (result !== true) setFailure(result);
					} catch (error) {
						setFailure(describeCloudError(error, t, t("files.closeDirtySaveFailed")));
					} finally {
						savingRef.current = false;
						setSaving(false);
					}
				}}>{many ? t("files.saveAll") : t("files.saveFile")}</Button>
			</div>
		</DialogContent>
	</Dialog>;
}
