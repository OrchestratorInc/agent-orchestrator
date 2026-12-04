import { Cloud, Cpu } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import { TRIGGER_CLASS } from "./chat/TurnSettingsBar";
import { SettingsOptionMenu } from "./settings/SettingsOptionMenu";

export type ComputePickerOption = { value: string; label: string; provider: string };

const AO_CLOUD = "";

/**
 * Where a new Cloud task runs: AO Cloud, or one of the org's own compute
 * connections that can run sessions now. It sits beside the project in the
 * tray under the composer, drawn like the project picker; the page shows it
 * only with byo_compute and a ready connection, so there is always a choice.
 */
export function ComputePicker({ value, options, disabled, onChange }: {
	value: string;
	options: readonly ComputePickerOption[];
	disabled?: boolean;
	onChange: (value: string) => void;
}) {
	const { t } = useTranslation();
	const aoCloud = t("compute.aoCloud");
	const selected = options.find((option) => option.value === value);
	const selectedLabel = selected?.label ?? aoCloud;
	const icon = (option: string, size: string) => option === AO_CLOUD
		? <Cloud aria-hidden="true" className={cn(size, "shrink-0")} />
		: <Cpu aria-hidden="true" className={cn(size, "shrink-0")} />;
	return (
		<SettingsOptionMenu<string>
			aria-label={t("compute.picker.aria", { value: selectedLabel })}
			value={selected ? value : AO_CLOUD}
			options={[
				{ value: AO_CLOUD, label: aoCloud },
				...options.map((option) => ({ value: option.value, label: option.label })),
			]}
			onChange={onChange}
			disabled={disabled}
			menuAlign="start"
			menuClassName="menu-keeps-icons w-64 max-h-72"
			triggerVariant="ghost"
			triggerClassName={cn(TRIGGER_CLASS, "w-fit shrink-0")}
			showCaret={false}
			menuItemClassName="gap-2! [&_svg]:text-current!"
			renderTrigger={() => (
				<span className="inline-flex min-w-0 items-center gap-1.5" data-compute-picker={selected ? "byo" : "ao_cloud"}>
					<span className="text-muted-foreground">{icon(selected ? value : AO_CLOUD, "size-icon-md")}</span>
					<span className="min-w-0 truncate">{selectedLabel}</span>
				</span>
			)}
			renderMenuItem={(option) => {
				const provider = options.find((candidate) => candidate.value === option.value)?.provider;
				return (
					<>
						{icon(option.value, "size-icon-lg")}
						{/* The connection's name wins the row; a long provider name truncates first. */}
						<span className="min-w-0 max-w-[60%] shrink-0 truncate">{option.label}</span>
						{provider && provider !== option.label ? <span className="ml-auto min-w-0 truncate pl-2 text-xs text-muted-foreground">{provider}</span> : null}
					</>
				);
			}}
		/>
	);
}
