/** True in the hosted web app, which runs this renderer in a browser behind packages/web-gateway. */
export const isWebApp = import.meta.env.VITE_AO_WEB === "1";
