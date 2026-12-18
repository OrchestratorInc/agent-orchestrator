import { useEffect, useSyncExternalStore } from "react";
import { Keyboard } from "react-native";
import { WindowOverlay } from "../WindowOverlay";
import { currentAttachPanel, registerAttachPanelHost, subscribeAttachPanel } from "./attachPanelStore";
import { CameraPanel } from "./CameraPanel";
import { PhotoPanel } from "./PhotoPanel";

/**
 * Answers takeAttachmentPhoto's and pickAttachmentPhotos' requests (see
 * ./attachPanelStore) with the camera or the recent photos panel. Mount once,
 * over every page. The panel is drawn in the window's overlay, the layer the
 * attach menu's card is in, so it can grow straight out of the card.
 */
export function AttachPanelHost() {
	const request = useSyncExternalStore(subscribeAttachPanel, currentAttachPanel, currentAttachPanel);
	useEffect(() => registerAttachPanelHost(), []);
	// A field left focused would hold the keyboard over the panel.
	useEffect(() => {
		if (request) Keyboard.dismiss();
	}, [request]);
	if (!request) return null;
	return (
		<WindowOverlay>
			{request.kind === "photos" ? <PhotoPanel key={request.id} request={request} /> : <CameraPanel key={request.id} request={request} />}
		</WindowOverlay>
	);
}
