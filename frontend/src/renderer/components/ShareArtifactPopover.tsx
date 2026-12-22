
import { type CloudShareAccess, type CloudShareFile, type HostShareLink } from "../../shared/cloud-share";

export type ShareScope = { baseUrl: string; account: string };
export type ShareAccessByUrl = ReadonlyMap<string, CloudShareAccess>;
const noSharedFiles: ShareAccessByUrl = new Map();
const noLinks: readonly HostShareLink[] = [];
export function useShareAvailable(): boolean { return false; }
export function useReconciledShareLinks(_enabled = false): ShareAccessByUrl { return noSharedFiles; }
export function useHostShareLinks(_enabled = false): readonly HostShareLink[] { return noLinks; }
export function useShareAccess() { return { baseUrl: "", signedIn: false, scope: { baseUrl: "", account: "" } }; }
export function useArtifactShareFile(_artifact: unknown): Omit<CloudShareFile, "baseUrl" | "shareId"> | undefined { return undefined; }
