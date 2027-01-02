export const usesPreviewWorkspaceData = import.meta.env.VITE_NO_ELECTRON === "1";

export const previewSample: "v1" | "v2" =
	usesPreviewWorkspaceData && typeof window !== "undefined" && (window as { __aoPreviewSample?: string }).__aoPreviewSample === "v2"
		? "v2"
		: "v1";
