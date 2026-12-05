import { useEffect, useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { getProject } from "./api";
import { isCloudHost } from "./cloud/mapping";
import { projectLetter, projectTileColor, repositoryOwnerAvatar } from "./repositoryAvatar";
import { useApp } from "./store";
import type { Theme } from "./theme";
import { useThemedStyles } from "./ThemeProvider";

/*
 * A project's icon, as the desktop sidebar draws it: the repository owner's
 * avatar in a small squircle, or a colour-coded first-letter tile while it
 * loads and whenever there is none or it fails.
 */

// Each project's avatar URL once its details have answered (null: it has
// none), shared by every row for the app's life, so a list scrolled or
// re-rendered never asks a machine twice.
const avatarUrls = new Map<string, string | null>();
const pending = new Map<string, Promise<string | null>>();

/** The owner avatar for a project on `hostId`, once its details say; undefined until then or with none. */
export function useProjectAvatar(hostId: string | undefined, projectId: string): string | undefined {
	const { configForHost } = useApp();
	const key = `${hostId ?? ""}\n${projectId}`;
	const [url, setUrl] = useState(() => avatarUrls.get(key) ?? undefined);
	useEffect(() => {
		if (avatarUrls.has(key)) {
			setUrl(avatarUrls.get(key) ?? undefined);
			return;
		}
		// A cloud project's repository goes through Orchestrator Cloud, not a machine: it keeps its tile.
		const config = hostId && !isCloudHost(hostId) ? configForHost(hostId) : null;
		if (!config) return;
		let live = true;
		let load = pending.get(key);
		if (!load) {
			load = getProject(config, projectId)
				.then((detail) => {
					const repo = detail.repo || detail.workspaceRepos?.[0]?.repo;
					const avatar = repo ? repositoryOwnerAvatar(repo, detail.repo ? { repo: detail.canonicalRepo, ownerAvatarUrl: detail.canonicalOwnerAvatarUrl } : undefined) : null;
					avatarUrls.set(key, avatar);
					return avatar;
				})
				// Not cached: a machine that was unreachable is asked again next time.
				.catch(() => null)
				.finally(() => pending.delete(key));
			pending.set(key, load);
		}
		void load.then((avatar) => { if (live) setUrl(avatar ?? undefined); });
		return () => { live = false; };
	}, [configForHost, hostId, key, projectId]);
	return url;
}

export function ProjectIcon({ hostId, projectId, name, size = 32 }: { hostId?: string; projectId: string; name: string; size?: number }) {
	const styles = useThemedStyles(makeStyles);
	const url = useProjectAvatar(hostId, projectId);
	const [loaded, setLoaded] = useState<string>();
	const [failed, setFailed] = useState<string>();
	const showImage = url !== undefined && failed !== url;
	const box = { width: size, height: size, borderRadius: Math.round(size / 4) };
	return (
		<View testID="project-icon" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.icon, box]}>
			{loaded === url && showImage ? null : (
				<View style={[styles.tile, box, { backgroundColor: projectTileColor(projectId) }]}>
					<Text style={[styles.letter, { fontSize: Math.round(size * 0.44) }]}>{projectLetter(name)}</Text>
				</View>
			)}
			{showImage ? (
				<Image
					source={{ uri: url }}
					onLoad={() => setLoaded(url)}
					onError={() => setFailed(url)}
					style={[StyleSheet.absoluteFill, box, loaded === url ? null : styles.hidden]}
				/>
			) : null}
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		icon: { flexShrink: 0, overflow: "hidden", borderCurve: "continuous" },
		tile: { alignItems: "center", justifyContent: "center", borderCurve: "continuous" },
		letter: { fontFamily: "DMSans_600SemiBold", fontWeight: "600", color: t.textPrimary, opacity: 0.8, includeFontPadding: false },
		hidden: { opacity: 0 },
	});
