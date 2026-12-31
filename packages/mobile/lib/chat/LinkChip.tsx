import { StyleSheet, Text } from "react-native";
import { githubLinkLabel, isGitHubItemLink, parsePullRequestLink, pullRequestChipLabel } from "../../../shared/pr/pull-request-link";
import { toneColor } from "../prView";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font } from "../tokens";
import { PR_TONES } from "../workerRowPullRequest";
import { LINK_GLYPH_FONT, LINK_GLYPHS } from "./linkGlyphs";
import { usePullRequestState } from "./pullRequestState";

const PAD = "\u202f";
const GAP = "\u00a0";
const LABEL_LENGTH = 40;

export type ChatLinkChip = { repo?: string; label: string; pullRequest?: { url: string; number: number } };

/** The chip a GitHub link is drawn as; undefined for one that stays an underlined link. */
export function chatLinkChip(url: string, text: string): ChatLinkChip | undefined {
	const pullRequest = parsePullRequestLink(url);
	const named = pullRequestChipLabel(url, text);
	if (pullRequest && named) return { repo: named.repo, label: `#${named.number}`, pullRequest };
	if (text === url) {
		const label = githubLinkLabel(url);
		return label ? { label } : undefined;
	}
	return isGitHubItemLink(url) && text.length <= LABEL_LENGTH ? { label: text } : undefined;
}

/** A GitHub link inside a line of chat text. `tinted` is on a coloured bubble, where everything takes the bubble's text colour. */
export function LinkChip({ chip, tinted, onPress }: { chip: ChatLinkChip; tinted?: boolean; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const state = usePullRequestState(chip.pullRequest?.url);
	const glyphColor = tinted ? undefined : { color: !state ? t.textPrimary : state === "draft" ? t.textSecondary : toneColor(t, PR_TONES[state]) };
	const label = chip.pullRequest ? `Pull request ${chip.repo ? `${chip.repo} ` : ""}${chip.pullRequest.number}${state ? `, ${state}` : ""}` : chip.label;
	return (
		<Text accessibilityRole="link" accessibilityLabel={label} onPress={onPress} style={tinted ? styles.tinted : styles.chip}>
			{PAD}<Text style={[styles.glyph, glyphColor]}>{LINK_GLYPHS[state ?? "github"]}</Text>{GAP}{chip.repo ? <Text style={tinted ? undefined : styles.repo}>{chip.repo}</Text> : null}{chip.label}{PAD}
		</Text>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	chip: { fontFamily: font.medium, fontWeight: "500", color: t.textPrimary, backgroundColor: t.bgSubtle },
	tinted: { fontFamily: font.medium, fontWeight: "500" },
	glyph: { fontFamily: LINK_GLYPH_FONT, fontWeight: "normal", fontStyle: "normal" },
	repo: { fontFamily: font.regular, fontWeight: "400", color: t.textSecondary },
});
