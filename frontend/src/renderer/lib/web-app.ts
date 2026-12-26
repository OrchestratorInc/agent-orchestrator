/** True in the hosted web app, which runs this renderer in a browser behind packages/web-gateway. */
export const isWebApp = import.meta.env.VITE_AO_WEB === "1";

/** Whether this is the web app on a phone-sized page, where the sidebar is a drawer and nothing opens over the chat by itself. */
export function isPhoneWebPage(): boolean {
	return isWebApp && window.innerWidth < 768;
}
