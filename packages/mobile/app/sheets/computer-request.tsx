import { useLocalSearchParams } from "expo-router";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { ComputerRequestSheet } from "../../lib/cloud/ComputerRequestSheet";

/** One exact task a Cloud session wants to run on one of the person's machines. */
export default function ComputerRequestRoute() {
	const { id } = useLocalSearchParams<{ id?: string }>();
	const { account } = useCloud();
	return id && account ? <ComputerRequestSheet key={`${account.id} ${id}`} id={id} /> : null;
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
