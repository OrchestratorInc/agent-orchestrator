import { useLocalSearchParams } from "expo-router";
import { ComputerRequestSheet } from "../../lib/cloud/ComputerRequestSheet";

/** One exact task a Cloud session wants to run on one of the person's machines. */
export default function ComputerRequestRoute() {
	const { id } = useLocalSearchParams<{ id?: string }>();
	return id ? <ComputerRequestSheet key={id} id={id} /> : null;
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
