import { Check, LoaderCircle } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { GitHubSetupPanel, WithGitHubState } from "../FirstRunSteps";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";

/** Installs the GitHub CLI on a connected host when it is missing, and signs it in there. */
export function HostGitHubDialog({ hostId, label, onClose }: { hostId: string; label: string; onClose: () => void }) {
	const { t } = useTranslation();
	return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
		<DialogContent className="max-w-lg">
			<DialogHeader>
				<DialogTitle>{t("remote.github.title", { label })}</DialogTitle>
				<DialogDescription>{t("remote.github.description")}</DialogDescription>
			</DialogHeader>
			<WithGitHubState hostId={hostId}>
				{({ known, hasGitHub }) => hasGitHub
					? <p role="status" className="flex items-center gap-2 text-control text-foreground"><Check className="size-icon-sm text-success" aria-hidden="true" />{t("startup.githubConnected")}</p>
					: known
						? <GitHubSetupPanel hostId={hostId} onReady={() => undefined} />
						: <p role="status" className="flex items-center gap-2 text-control text-muted-foreground"><LoaderCircle className="size-icon-sm animate-spin" aria-hidden="true" />{t("session.statusChecking")}</p>}
			</WithGitHubState>
		</DialogContent>
	</Dialog>;
}
