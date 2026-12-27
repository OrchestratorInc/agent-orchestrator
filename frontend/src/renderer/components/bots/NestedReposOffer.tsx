import { useTranslation } from "react-i18next";
import { Button } from "../ui/button";
import { SETUP_CARD_CLASS } from "./SetupQuestionCard";

const SHOWN = 6;

function lastSegment(path: string) {
	return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
}

/** A picked folder that holds several repos can't join as one: offers adding the repos inside it instead. */
export function NestedReposOffer({ folder, repos, disabled, onAdd, onDismiss }: {
	folder: string;
	repos: readonly string[];
	disabled?: boolean;
	onAdd: (repos: string[]) => void;
	onDismiss: () => void;
}) {
	const { t } = useTranslation();
	const root = folder.replace(/[\\/]+$/, "");
	const names = repos.map((repo) => (repo.startsWith(root) ? repo.slice(root.length).replace(/^[\\/]+/, "") : lastSegment(repo)) || lastSegment(repo));
	return (
		<div className={SETUP_CARD_CLASS} data-nested-repos-offer="">
			<p className="px-1 text-sm font-medium text-foreground">{t("bots.repos.nestedTitle", { folder: lastSegment(folder) })}</p>
			<p className="px-1 text-xs text-muted-foreground">{t("bots.repos.nestedHint")}</p>
			<p className="truncate px-1 text-xs text-foreground" title={names.join(", ")}>
				{names.slice(0, SHOWN).join(", ")}
				{names.length > SHOWN ? <span className="text-muted-foreground"> {t("bots.repos.nestedMore", { n: names.length - SHOWN })}</span> : null}
			</p>
			<div className="mt-1 flex items-center gap-1.5 border-t border-border px-0.5 pt-2">
				<Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={onDismiss}>{t("bots.repos.nestedDismiss")}</Button>
				<span className="flex-1" />
				<Button type="button" size="sm" variant="primary" disabled={disabled} onClick={() => onAdd([...repos])}>{t("bots.repos.nestedAdd")}</Button>
			</div>
		</div>
	);
}
