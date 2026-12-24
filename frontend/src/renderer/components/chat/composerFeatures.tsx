import type { TFunction } from "i18next";
import type { ComponentType } from "react";
import { CalendarClock, CheckWaves, Frame, MousePointerClick, Package, Plus } from "@/components/app-icons";
import { BrowserIcon } from "../icons";

/**
 * Orchestrator's own features in the `/` menu. Picking one puts a chip in the
 * message that reads as the feature's name and sends the agent a short
 * instruction to use it: the agent already has Orchestrator's tools, so a plain
 * sentence is all it needs.
 */
export type ComposerFeatureId = "canvas" | "browser" | "computerUse" | "review" | "artifact" | "automation" | "newSession";

/** The chip a picked feature becomes. */
export type ComposerFeature = { kind: "feature"; id: ComposerFeatureId; label: string; wire: string };

/** Which features this composer can offer, read from the app's settings. */
export type ComposerFeatureAvailability = { canvas: boolean; computerUse: boolean };

type FeatureIcon = ComponentType<{ className?: string; strokeWidth?: number; "aria-hidden"?: "true" }>;

type FeatureDef = {
	id: ComposerFeatureId;
	label: (t: TFunction) => string;
	description: (t: TFunction) => string;
	icon: FeatureIcon;
	/**
	 * Lucide and Myna glyphs are drawn on a 24-unit grid, the editorial set on 17,
	 * so at the menu's 14px a default stroke reads lighter. This brings their line
	 * to the editorial weight (1.35 on 17 units is about 1.1px).
	 */
	strokeWidth?: number;
	/** What the message carries in the chip's place. Written for the agent, so it stays English. */
	wire: string;
	offered?: (available: ComposerFeatureAvailability) => boolean;
};

const GRID_24_STROKE = 1.9;

const FEATURES: readonly FeatureDef[] = [
	{
		id: "canvas",
		label: (t) => t("inspector.canvas"),
		description: (t) => t("composerMenu.feature.canvas"),
		icon: Frame,
		strokeWidth: GRID_24_STROKE,
		wire: "Use the Orchestrator design canvas for this.",
		offered: (available) => available.canvas,
	},
	{
		id: "browser",
		label: (t) => t("inspector.browser"),
		description: (t) => t("composerMenu.feature.browser"),
		icon: BrowserIcon,
		wire: "Check it in the Orchestrator Browser panel.",
	},
	{
		id: "computerUse",
		label: (t) => t("inspector.computerUse"),
		description: (t) => t("composerMenu.feature.computerUse"),
		icon: MousePointerClick,
		wire: "Use computer use for this.",
		offered: (available) => available.computerUse,
	},
	{
		id: "review",
		label: (t) => t("composerMenu.review"),
		description: (t) => t("composerMenu.feature.review"),
		icon: CheckWaves,
		strokeWidth: GRID_24_STROKE,
		wire: "Start Orchestrator's built-in review of this session's pull request.",
	},
	{
		id: "artifact",
		label: (t) => t("composerMenu.createArtifact"),
		description: (t) => t("composerMenu.feature.artifact"),
		icon: Package,
		wire: "Create an Orchestrator artifact with the result.",
	},
	{
		id: "automation",
		label: (t) => t("composerMenu.automation"),
		description: (t) => t("composerMenu.feature.automation"),
		icon: CalendarClock,
		wire: "Set this up as an Orchestrator automation.",
	},
	{
		id: "newSession",
		label: (t) => t("shell.newSession"),
		description: (t) => t("composerMenu.feature.newSession"),
		icon: Plus,
		wire: "Hand this off to a new Orchestrator session.",
	},
];

const BY_ID = new Map(FEATURES.map((feature) => [feature.id, feature]));

/** A feature as the menu lists it. */
export type ComposerFeatureEntry = { id: ComposerFeatureId; label: string; description: string; chip: ComposerFeature };

export function composerFeatures(t: TFunction, available: ComposerFeatureAvailability): ComposerFeatureEntry[] {
	return FEATURES.filter((feature) => feature.offered?.(available) ?? true).map((feature) => {
		const label = feature.label(t);
		return { id: feature.id, label, description: feature.description(t), chip: { kind: "feature", id: feature.id, label, wire: feature.wire } };
	});
}

/** A feature's chip keeps `feature:<id>` as its value, so its icon is found again after a reload. */
export const FEATURE_CHIP_PREFIX = "feature:";

export function featureChipId(value: string): ComposerFeatureId | undefined {
	if (!value.startsWith(FEATURE_CHIP_PREFIX)) return undefined;
	const id = value.slice(FEATURE_CHIP_PREFIX.length);
	return BY_ID.has(id as ComposerFeatureId) ? (id as ComposerFeatureId) : undefined;
}

/** What a feature does, as its `/` menu row says it: its chip's hover card. */
export function featureDescription(id: ComposerFeatureId, t: TFunction): string | undefined {
	return BY_ID.get(id)?.description(t);
}

export function ComposerFeatureIcon({ id, className }: { id: ComposerFeatureId; className?: string }) {
	const feature = BY_ID.get(id);
	if (!feature) return null;
	const Icon = feature.icon;
	return <Icon aria-hidden="true" className={className} {...(feature.strokeWidth ? { strokeWidth: feature.strokeWidth } : {})} />;
}
