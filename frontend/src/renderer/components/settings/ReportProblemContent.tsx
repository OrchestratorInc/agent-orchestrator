import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { collectReportProblemDiagnostics, localDiagnostics, startProblemReport } from "../../lib/report-problem";
import { useShell } from "../../lib/shell-context";
import { Button } from "../ui/button";

export function ReportProblemContent({ active }: { active: boolean }) {
	const { t } = useTranslation();
	const { daemonStatus } = useShell();
	const [opening, setOpening] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [diagnosticText, setDiagnosticText] = useState("");
	useEffect(() => {
		if (!active) return;
		let cancelled = false;
		void collectReportProblemDiagnostics().then((diagnostics) => {
			if (!cancelled) setDiagnosticText(localDiagnostics(diagnostics));
		});
		return () => { cancelled = true; };
	}, [active]);
	const report = async () => {
		setOpening(true);
		setError(null);
		const failure = await startProblemReport(daemonStatus.state);
		setOpening(false);
		if (failure) setError(failure);
	};
	return (
		<div className="flex flex-col items-start gap-3">
			<p className="text-sm text-muted-foreground">{t("report.description")}</p>
			<Button loading={opening} loadingLabel={t("report.opening")} disabled={!active} onClick={() => void report()}>
				{t("report.action")}
			</Button>
			{error ? <p role="alert" className="text-sm text-error">{error}</p> : null}
			<pre className="whitespace-pre-wrap text-xs text-muted-foreground">{diagnosticText}</pre>
		</div>
	);
}
