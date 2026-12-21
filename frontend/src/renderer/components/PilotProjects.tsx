import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { clientForSessionHost } from "../lib/host-clients";
import { apiErrorException } from "../lib/api-error-exception";
import { aoBridge } from "../lib/bridge";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";

export type ProjectLink = { id: string; name: string; pc: boolean; remote: boolean };

export function ProjectDialog({ existing, remoteId, connected, close, select }: {
	existing?: ProjectLink; remoteId: string; connected: boolean; close: () => void; select: (id: string) => void;
}) {
	const client = useQueryClient();
	const [id] = useState(() => existing?.id ?? "aoq-" + crypto.randomUUID());
	const [name, setName] = useState(existing?.name ?? "");
	const [pc, setPC] = useState("");
	const [remote, setRemote] = useState("");
	const [added, setAdded] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const localDone = existing?.pc || added.includes("PC");
	const remoteDone = existing?.remote || added.includes("the-closet");
	async function save() {
		setBusy(true);
		setError("");
		let machine = "";
		try {
			for (const [host, path, done] of [[undefined, pc, localDone], [remoteId, remote, remoteDone]] as const) {
				if (done || !path.trim()) continue;
				machine = host ? "the-closet" : "PC";
				if (host && !connected) throw new Error("Reconnect to the host and retry.");
				const { data, error } = await clientForSessionHost(host).POST("/api/v1/projects", {
					body: { path: path.trim(), name: name.trim(), projectId: id },
				});
				if (error) throw apiErrorException(error, "Unable to add this checkout.");
				if (data?.project.id !== id) throw new Error("This checkout belongs to another project.");
				const label = machine;
				setAdded(old => [...old, label]);
				await client.invalidateQueries({ queryKey: workspaceQueryKeyForHost(host) });
			}
			select(id);
		} catch (e) {
			setError(machine + " · " + (e instanceof Error ? e.message : "Could not add project"));
		} finally { setBusy(false); }
	}
	return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
		<DialogContent className="pilot-plan" aria-describedby={undefined} showCloseButton={!busy}>
			<DialogTitle>{existing ? "Connect another machine" : "Add project"}</DialogTitle>
			<form onSubmit={e => { e.preventDefault(); if (!busy) void save(); }}>
				<label>Project name<input required maxLength={80} disabled={busy || !!existing || !!added.length} value={name} onChange={e => setName(e.target.value)} /></label>
				<p>Choose an existing Git checkout on one or both machines. Tasks are shared. Files stay on each machine.</p>
				{localDone ? <small>PC connected</small> : <label>PC folder<input disabled={busy} value={pc} onChange={e => setPC(e.target.value)} />
					<button type="button" disabled={busy} onClick={async () => { const path = await aoBridge.app.chooseDirectory(); if (path) { setPC(path); if (!name && !existing) setName(path.split(/[\\/]/).pop() ?? ""); } }}>Browse…</button></label>}
				{remoteDone ? <small>the-closet connected</small> : <label>the-closet folder<input placeholder="/home/user/repository" disabled={busy || !connected} value={remote} onChange={e => setRemote(e.target.value)} />{!connected && "Host offline"}</label>}
				{error && <p role="alert">{error}</p>}
				<footer><button type="button" disabled={busy} onClick={close}>Close</button>
					<button type="submit" disabled={busy || !name.trim() || !((!localDone && pc.trim()) || (!remoteDone && connected && remote.trim()))}>{busy ? "Connecting…" : existing ? "Connect" : "Add project"}</button></footer>
			</form>
		</DialogContent>
	</Dialog>;
}
