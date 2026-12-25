import { useTranslation } from "react-i18next";

/** The files a move to this computer leaves behind, to be deleted with the Cloud session. */
export function LooseFileList({ files }: { files?: { total: number; paths: string[] } }) {
	const { t } = useTranslation();
	if (!files) return null;
	const more = files.total - files.paths.length;
	return (
		<>
			<p className="text-sm text-warning">{t("moveHere.looseFiles", { count: files.total })}</p>
			<ul
				className="settings-thin-scrollbar flex max-h-40 flex-col gap-0.5 overflow-y-auto font-mono text-xs text-muted-foreground"
				aria-label={t("moveHere.looseFiles", { count: files.total })}
			>
				{files.paths.map((path) => (
					<li key={path} className="break-all">{path}</li>
				))}
				{more > 0 ? <li>{t("bots.repoSetup.more", { count: more })}</li> : null}
			</ul>
		</>
	);
}
