import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { saveSecretFile, useSecretSources } from "../../hooks/useSecretAccounts";
import { SECRET_REFERENCE_PLACEHOLDER, SecretInput, SecretSourceMenu } from "../SecretFields";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";

const NAME_PLACEHOLDER = "API_KEY";
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** What the agent reads in place of the secret. */
const secretMention = (name: string, path: string) => `${name} (saved in "${path.replaceAll("\\", "/")}"; read it inside commands and never print it)`;

export const mentionedSecretNames = (text: string) => [...text.matchAll(/([A-Za-z_][A-Za-z0-9_]*) \(saved in "/g)].map((match) => match[1]);

export function AddSecretDialog({ hostId, initialValue, takenNames, onAdd, onClose }: {
	hostId: string;
	initialValue: string;
	takenNames: string[];
	onAdd: (name: string, mention: string) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation();
	const id = useId();
	const accounts = useSecretSources(hostId);
	const [accountId, setAccountId] = useState("");
	const [reference, setReference] = useState("");
	const [value, setValue] = useState(initialValue);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const trimmed = name.trim();
	const problem = trimmed === "" ? "" : takenNames.includes(trimmed) ? t("secret.nameTaken") : SECRET_NAME.test(trimmed) ? "" : t("secret.nameInvalid");
	const complete = (accountId ? reference : value).trim() !== "" && trimmed !== "" && !problem;

	const add = async () => {
		setBusy(true);
		setError("");
		try {
			const path = await saveSecretFile(accountId ? { reference: { accountId, reference: reference.trim() } } : { value: value.trim() }, hostId);
			onAdd(trimmed, secretMention(trimmed, path));
			onClose();
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : t("settings.secrets.saveFailed"));
			setBusy(false);
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
			<DialogContent showCloseButton={false}>
				<DialogHeader>
					<DialogTitle>{t("settings.secrets.addTitle")}</DialogTitle>
					<DialogDescription>{t("secret.privacy")}</DialogDescription>
				</DialogHeader>
				<form
					id={id}
					autoComplete="off"
					className="flex min-h-0 flex-col gap-4 overflow-y-auto"
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						if (complete && !busy) void add();
					}}
				>
					<div className="grid gap-1.5">
						<label className="text-xs text-muted-foreground" htmlFor={`${id}-value`}>{t("settings.secrets.value")}</label>
						<div className="flex min-w-0 items-center gap-2">
							{accounts.length > 0 ? <SecretSourceMenu value={accountId} sources={accounts} onChange={setAccountId} disabled={busy} /> : null}
							<SecretInput
								key={accountId}
								id={`${id}-value`}
								autoFocus
								disabled={busy}
								masked={!accountId}
								placeholder={accountId ? SECRET_REFERENCE_PLACEHOLDER : t("secret.paste")}
								value={accountId ? reference : value}
								onChange={(event) => (accountId ? setReference : setValue)(event.target.value)}
							/>
						</div>
					</div>
					<div className="grid gap-1.5">
						<label className="text-xs text-muted-foreground" htmlFor={`${id}-name`}>{t("settings.secrets.name")}</label>
						<Input id={`${id}-name`} aria-describedby={problem ? `${id}-problem` : undefined} aria-invalid={problem ? true : undefined} autoComplete="off" disabled={busy} placeholder={NAME_PLACEHOLDER} spellCheck={false} value={name} onChange={(event) => setName(event.target.value)} />
						{problem ? <p id={`${id}-problem`} className="text-xs text-destructive">{problem}</p> : null}
					</div>
					{error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
				</form>
				<DialogFooter className="flex-row justify-end">
					<Button type="button" variant="secondary" disabled={busy} onClick={onClose}>{t("confirm.cancel")}</Button>
					<Button type="submit" form={id} variant="primary" disabled={!complete} loading={busy} loadingLabel={t("settings.agentAccounts.saving")}>{t("secret.add")}</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
