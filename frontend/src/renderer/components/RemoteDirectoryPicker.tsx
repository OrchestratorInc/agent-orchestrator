import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { apiErrorException } from "../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronRight, Folder, FolderGit2, FolderPlus } from "@/components/app-icons";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { clientForHost } from "../lib/host-clients";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { CloseButton } from "./ui/close-button";
import { Pressable } from "./ui/pressable";
import { Input } from "./ui/input";
import { Skeleton } from "./ui/skeleton";

export type DirectoryDraft = { path: string; lookup: string; picked: string[] };

/** The only host-specific part of the shared create-project flow: browse the daemon's filesystem. */
export function RemoteDirectoryPicker({ hostId, hostLabel, connected, initialPath = "", draft, onDraftChange, onChoose, onChooseMany, onClose }: {
	hostId: string;
	hostLabel: string;
	connected: boolean;
	initialPath?: string;
	draft?: DirectoryDraft;
	onDraftChange?: (draft: DirectoryDraft) => void;
	onChoose: (path: string) => void;
	/** Lets several folders be ticked, across folders too, and takes them all at once. */
	onChooseMany?: (paths: string[]) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation();
	// Browsing takes absolute paths only, so a "~/…" default, which may not exist there yet, opens the host's home folder.
	const start = initialPath.startsWith("~") ? "" : initialPath;
	const [localDraft, setLocalDraft] = useState<DirectoryDraft>({ path: start, lookup: start, picked: [] });
	const { path, lookup, picked } = draft ?? localDraft;
	const update = onDraftChange ?? setLocalDraft;
	const navigate = (next: string) => update({ path: next, lookup: next, picked });
	const directory = useQuery({
		queryKey: ["remote-fs-dirs", hostId, lookup],
		enabled: connected,
		retry: false,
		queryFn: async () => {
			const { data, error } = await clientForHost(hostId).GET("/api/v1/fs/dirs", { params: { query: lookup ? { path: lookup } : {} } });
			if (error || !data) throw apiErrorException(error, t("remote.directoryPicker.listFailed"));
			return data;
		},
	});
	const queryClient = useQueryClient();
	const [folderName, setFolderName] = useState<string>();
	const createFolder = useMutation({
		mutationFn: async (input: { parent: string; name: string }) => {
			const { data, error } = await clientForHost(hostId).POST("/api/v1/fs/dirs", { body: input });
			if (error || !data) throw apiErrorException(error, t("remote.directoryPicker.createFailed"));
			return data.path;
		},
		onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["remote-fs-dirs", hostId] }); },
	});
	const browse = (next: string) => {
		setFolderName(undefined);
		createFolder.reset();
		navigate(next);
	};
	const browseRef = useRef(browse);
	browseRef.current = browse;
	return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
		<DialogContent showCloseButton={false} className="flex max-h-[min(640px,calc(100dvh-24px))] w-[min(560px,calc(100vw-24px))] flex-col overflow-hidden p-0 gap-0 max-w-none">
			<div className="flex items-center gap-3 border-b border-border px-4 py-3">
				<DialogTitle className="min-w-0 flex-1 truncate text-balance text-lg font-semibold">{t("remote.directoryPicker.title", { host: hostLabel })}</DialogTitle>
				<DialogDescription className="sr-only">{t("remote.directoryPicker.description")}</DialogDescription>
				<CloseButton size="icon-sm" aria-label={t("remote.directoryPicker.close")} onClick={onClose} />
			</div>
			<form className="flex gap-2 p-4" onSubmit={(event) => { event.preventDefault(); browse(path.trim()); }}>
				<Input aria-label={t("remote.directoryPicker.path")} value={path} onChange={(event) => update({ path: event.target.value, lookup, picked })} disabled={!connected} placeholder="/home/you/code" />
				<Button type="submit" variant="secondary" disabled={!connected}>{t("remote.directoryPicker.go")}</Button>
			</form>
			<div className="flex items-center gap-2 border-y border-border px-4 py-2">
				<Button type="button" variant="ghost" size="icon-sm" aria-label={t("remote.directoryPicker.parent")} disabled={!connected || !directory.data || directory.data.parent === directory.data.path} onClick={() => { if (directory.data) browse(directory.data.parent); }}><ArrowUp className="size-icon-md" aria-hidden="true" /></Button>
				<span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={directory.data?.path}>{directory.data?.path ?? t("remote.directoryPicker.current")}</span>
				<Button type="button" variant="ghost" size="sm" disabled={!connected || !directory.data || folderName !== undefined} onClick={() => setFolderName("")}><FolderPlus aria-hidden="true" />{t("remote.directoryPicker.newFolder")}</Button>
				<Button type="button" variant="primary" size="sm" disabled={!connected || (!picked.length && !directory.data)} onClick={() => (onChooseMany && picked.length ? onChooseMany(picked) : directory.data && onChoose(directory.data.path))}>{picked.length ? t("remote.directoryPicker.addSelected", { count: picked.length }) : t("remote.directoryPicker.use")}</Button>
			</div>
			{folderName !== undefined && directory.data ? <form className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2" onSubmit={(event) => { event.preventDefault(); if (directory.data && folderName.trim()) createFolder.mutate({ parent: directory.data.path, name: folderName.trim() }, { onSuccess: (created) => browseRef.current(created) }); }}>
				<Input autoFocus className="min-w-0 flex-1" aria-label={t("remote.directoryPicker.folderName")} placeholder={t("remote.directoryPicker.folderName")} value={folderName} disabled={!connected || createFolder.isPending} onChange={(event) => { setFolderName(event.target.value); createFolder.reset(); }} />
				<Button type="button" variant="secondary" size="sm" disabled={createFolder.isPending} onClick={() => { setFolderName(undefined); createFolder.reset(); }}>{t("confirm.cancel")}</Button>
				<Button type="submit" variant="primary" size="sm" loading={createFolder.isPending} loadingLabel={t("remote.directoryPicker.creatingFolder")} disabled={!connected || !folderName.trim()}>{t("remote.directoryPicker.createFolder")}</Button>
				{createFolder.isError ? <p role="alert" className="w-full text-xs text-destructive">{createFolder.error.message}</p> : null}
			</form> : null}
			<div className="min-h-20 overflow-y-auto p-2">
				{!connected ? <p role="alert" className="p-3 text-sm text-destructive">{t("remote.directoryPicker.connect", { host: hostLabel })}</p> : directory.isPending ? <div role="status" aria-label={t("remote.directoryPicker.loading")} className="space-y-2 p-2"><Skeleton className="h-7 w-full" /><Skeleton className="h-7 w-4/5" /></div> : directory.isError ? <div className="flex items-center justify-between gap-2 p-3"><p role="alert" className="text-sm text-destructive">{directory.error.message}</p><Button type="button" variant="secondary" size="sm" onClick={() => void directory.refetch()}>{t("remote.directoryPicker.retry")}</Button></div> : directory.data?.entries.length ? directory.data.entries.map((entry) => {
					const row = <Pressable key={entry.path} className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-primary" onClick={() => browse(entry.path)}>
					{entry.gitRepo ? <FolderGit2 className="size-icon-md shrink-0 text-muted-foreground" aria-hidden="true" /> : <Folder className="size-icon-md shrink-0 text-muted-foreground" aria-hidden="true" />}
					<span className="min-w-0 flex-1 truncate">{entry.name}</span><ChevronRight className="size-icon-md shrink-0 text-muted-foreground" aria-hidden="true" />
				</Pressable>;
					return onChooseMany ? <div key={entry.path} className="flex items-center gap-2 pl-2">
						<Checkbox checked={picked.includes(entry.path)} aria-label={t("remote.directoryPicker.select", { name: entry.name })} onCheckedChange={(checked) => update({ path, lookup, picked: checked === true ? [...picked, entry.path] : picked.filter((item) => item !== entry.path) })} />
						{row}
					</div> : row;
				}) : <p className="p-3 text-sm text-muted-foreground">{t("remote.directoryPicker.empty")}</p>}
				{directory.data?.truncated && <p className="px-2 py-1 text-xs text-muted-foreground">{t("remote.directoryPicker.truncated")}</p>}
			</div>
		</DialogContent>
	</Dialog>;
}
