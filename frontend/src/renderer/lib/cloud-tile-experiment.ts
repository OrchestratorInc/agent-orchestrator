/**
 * The Add Project Cloud tile's copy experiment. Half of installs (the share
 * is offering.cloudSuggestions.tileCopySplitPct, default 50) see the new
 * Orchestrator Cloud copy with its price badge ("benefit"); the rest keep the
 * copy the tile had before ("control"). The bucket is drawn once per install
 * and kept, so an install sees the same copy every time; the placement events
 * record the variant.
 */

import { useCloudOffering } from "../hooks/useCloudOffering";
import { installTileCopyBucket } from "./cloud-tile-bucket";
import type { CloudCpOffering } from "./cloud-cp/types";
import type { CloudOfferBadge } from "./cloud-free";
import type { ProjectPlacementVariant } from "./cloud-telemetry";

export const DEFAULT_TILE_COPY_SPLIT_PCT = 50;

/** The share of installs on the new copy, 0 to 100, from the offering; the default when absent or invalid. */
export function tileCopySplitPct(offering: Pick<CloudCpOffering, "cloudSuggestions"> | undefined): number {
	const value = offering?.cloudSuggestions?.tileCopySplitPct;
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_TILE_COPY_SPLIT_PCT;
	return Math.min(100, Math.max(0, Math.round(value)));
}

/** Buckets below the split see the new copy: 0 is nobody, 100 everyone. */
export function tileCopyVariant(splitPct: number, bucket: number): ProjectPlacementVariant {
	return bucket < splitPct ? "benefit" : "control";
}

/** This install's tile copy, for the signed-in org's split (the default signed out). */
export function useCloudTileCopyVariant(): ProjectPlacementVariant {
	const offering = useCloudOffering();
	return tileCopyVariant(tileCopySplitPct(offering.org?.offering), installTileCopyBucket());
}

/** What the Cloud tile says: the title and hint message keys, and whether it shows the price badge. */
export type PlacementCloudCopy = {
	title: "createProject.placementCloud" | "createProject.placementCloudBenefit";
	hint: "createProject.placementCloudDesc" | "createProject.placementCloudBenefitDesc";
	badge: CloudOfferBadge | null;
};

/**
 * The tile's copy for a variant: control keeps the earlier wording and no
 * badge; benefit names Orchestrator Cloud, says what it does for you, and
 * shows the price badge (the free hour, or Starter) when there is one.
 */
export function placementCloudCopy(variant: ProjectPlacementVariant, badge: CloudOfferBadge | null): PlacementCloudCopy {
	if (variant === "control") return { title: "createProject.placementCloud", hint: "createProject.placementCloudDesc", badge: null };
	return { title: "createProject.placementCloudBenefit", hint: "createProject.placementCloudBenefitDesc", badge };
}
