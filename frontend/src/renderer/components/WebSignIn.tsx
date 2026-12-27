import { useTranslation } from "react-i18next";
import { AOMascot } from "./AOMascot";
import { Button } from "./ui/button";

/** What the hosted web app shows until its gateway has a signed-in session. */
export function WebSignIn({ problem, onRetry, onSignIn }: { problem?: "failed" | "unavailable"; onRetry: () => void; onSignIn: () => void }) {
	const { t } = useTranslation();
	return (
		<main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-background px-6 text-center text-foreground">
			<AOMascot className="size-14" />
			<div className="flex max-w-sm flex-col gap-2">
				<h1 className="text-heading font-semibold">{t("webApp.title")}</h1>
				<p className="text-pretty text-sm text-muted-foreground">{t("webApp.description")}</p>
			</div>
			{problem ? <p className="max-w-sm text-pretty text-control text-destructive" role="alert">{t(problem === "failed" ? "webApp.signInFailed" : "webApp.unavailable")}</p> : null}
			{problem === "unavailable"
				? <Button onClick={onRetry} type="button" variant="primary">{t("notify.retry")}</Button>
				: <Button onClick={onSignIn} type="button" variant="primary">{t("shell.signInToAOCloud")}</Button>}
		</main>
	);
}
