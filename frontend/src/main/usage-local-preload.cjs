// App shell only. No navigation, credential, process or arbitrary URL parameters.
{
	const { contextBridge, ipcRenderer } = require("electron");
	if (location.protocol === "app:" && location.hostname === "renderer" && process.isMainFrame && ipcRenderer.sendSync("local-usage:available") === true) {
		contextBridge.exposeInMainWorld("aoLocalReadings", {
			website: id=>ipcRenderer.invoke("local-usage:website",id),
   router: () => ipcRenderer.invoke("local-usage:router"),
			muse: () => ipcRenderer.invoke("local-usage:muse"),
			copilot: () => ipcRenderer.invoke("local-usage:copilot"),
			release: () => ipcRenderer.invoke("local-usage:release"),
		});
	}
}
