import { useEffect } from "react";
import { isCancelledError } from "@tanstack/react-query";
import { isNotFound, isRedirect, type ErrorComponentProps } from "@tanstack/react-router";
import { captureRendererException } from "../lib/telemetry";

// A query cancelled by navigation/teardown is benign: neither the fallback UI
// nor telemetry may treat it as a crash. Shared by RouteErrorFallback and the
// route error capture path so both apply the exact same predicate.
export function isRouteCancellation(error: unknown): boolean {
	return isCancelledError(error) || (error instanceof Error && error.name === "AbortError");
}

// Session hosts keep ownership of the visible error panel.
export function reportRouteError(error: unknown): void {
	if (!isNotFound(error) && !isRedirect(error) && !isRouteCancellation(error)) void captureRendererException(error, { operation: "route", source: "route-error" });
}

export function RouteErrorCapture({ error }: ErrorComponentProps) {
	useEffect(() => { reportRouteError(error); }, [error]);
	return null;
}
