import { useCloudOrg } from "../../hooks/useCloudOrg";
import { SecretsSection } from "./SecretsSection";

/** The signed-in person's own secrets in the current organization. */
export function PersonalSecretsSection({ titleHidden }: { titleHidden?: boolean }) {
	const orgId = useCloudOrg().org?.id ?? "";
	return <SecretsSection orgId={orgId} scope="me" titleHidden={titleHidden} />;
}
