import { Eye, EyeOff } from "@/components/app-icons";
import { useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import type { SecretAccount } from "../hooks/useSecretAccounts";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";

export const SECRET_PROVIDER_NAME = "1Password";
export const SECRET_REFERENCE_PLACEHOLDER = "op://vault/item/field";

/** Picks where a secret comes from: typed in ("") or one of the 1Password accounts. */
export function SecretSourceMenu({ value, sources, onChange, disabled }: {
	value: string;
	sources: SecretAccount[];
	onChange: (accountId: string) => void;
	disabled?: boolean;
}) {
	const { t } = useTranslation();
	return (
		<SettingsOptionMenu
			aria-label={t("secret.source")}
			value={value}
			onChange={onChange}
			disabled={disabled}
			menuAlign="start"
			placeholder={SECRET_PROVIDER_NAME}
			options={[
				{ value: "", label: t("settings.secrets.value") },
				...sources.map((account) => ({ value: account.id, label: account.name, group: SECRET_PROVIDER_NAME })),
			]}
		/>
	);
}

export function SecretInput({ masked = true, ...props }: Omit<ComponentProps<typeof Input>, "type"> & { masked?: boolean }) {
	const { t } = useTranslation();
	const [shown, setShown] = useState(false);
	return (
		<div className="flex min-w-0 flex-1 items-center gap-1">
			<Input autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false} type={masked && !shown ? "password" : "text"} {...props} />
			{masked ? (
				<Button type="button" size="icon-sm" variant="quiet" disabled={props.disabled} aria-label={t(shown ? "secret.hide" : "secret.show")} title={t(shown ? "secret.hide" : "secret.show")} onClick={() => setShown(!shown)}>
					{shown ? <EyeOff aria-hidden="true" className="size-icon-sm" /> : <Eye aria-hidden="true" className="size-icon-sm" />}
				</Button>
			) : null}
		</div>
	);
}
