import { randomUUID } from "node:crypto";
import type {
  BrowserAnnotationCancelPayload,
  BrowserAnnotationContext,
  BrowserAnnotationSession,
  BrowserAnnotationStatePayload,
} from "../../shared/browser-annotations";
import type { BrowserEntry, BrowserViewHostOptions } from "./types";
import { shellContents } from "./utils";

export function isValidAnnotationContext(
  value: unknown,
): value is BrowserAnnotationContext {
  if (typeof value !== "object" || value === null) return false;
  const context = value as {
    url?: unknown;
    tag?: unknown;
    classes?: unknown;
    selector?: unknown;
    size?: unknown;
    computedStyle?: unknown;
  };
  if (typeof context.url !== "string") return false;
  if (typeof context.tag !== "string") return false;
  if (!Array.isArray(context.classes)) return false;
  if (typeof context.selector !== "string") return false;
  if (typeof context.size !== "object" || context.size === null) return false;
  const size = context.size as { width?: unknown; height?: unknown };
  if (typeof size.width !== "number" || typeof size.height !== "number")
    return false;
  if (
    typeof context.computedStyle !== "object" ||
    context.computedStyle === null
  )
    return false;
  return true;
}

export function isValidAnnotationSession(
  value: unknown,
): value is BrowserAnnotationSession {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<BrowserAnnotationSession>;
  if (
    session.version !== 1 ||
    !session.page ||
    typeof session.page.url !== "string"
  )
    return false;
  if (
    !Array.isArray(session.annotations) ||
    !Array.isArray(session.screenshots)
  )
    return false;
  return session.annotations.every((annotation) =>
    Boolean(
      annotation &&
      typeof annotation.id === "string" &&
      typeof annotation.number === "number" &&
      (annotation.kind === "comment" || annotation.kind === "adjustment") &&
      typeof annotation.body === "string" &&
      annotation.target &&
      isValidAnnotationContext(annotation.target.context) &&
      Array.isArray(annotation.adjustments),
    ),
  );
}


export function cancelAnnotation(
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  reason: BrowserAnnotationCancelPayload["reason"],
  inFront = true,
  saveDraft = false,
): void {
  if (!entry.annotationEnabled) return;
  entry.annotationEnabled = false;
  void entry.picker?.sync();
  entry.view.webContents.send("browser:annotation:setMode", { enabled: false, ...(saveDraft ? { saveDraft } : {}) });
  if (!inFront) return;
  shellContents(options).send("browser:annotation:canceled", {
    viewId: entry.state.viewId,
    reason,
  });
}

/** Tells the tab's overlay whether it is annotating, and with which batch. */
export function sendAnnotationMode(entry: BrowserEntry, session?: BrowserAnnotationSession): void {
  const enabled = entry.annotationEnabled;
  if (enabled) entry.annotationPage = annotationPageKey(entry);
  entry.view.webContents.send("browser:annotation:setMode", {
    enabled,
    ...(enabled && entry.annotationRun ? { run: entry.annotationRun } : {}),
    ...(entry.agentTab !== undefined ? { remote: true, pageUrl: entry.remote?.annotationUrl ?? entry.remote?.url } : {}),
    ...(session ? { session } : {}),
    ...(entry.annotationTheme ? { theme: entry.annotationTheme } : {}),
    ...(entry.annotationDictation ? { dictation: true } : {}),
  });
}

// An agent tab's key keeps the hash: its page may route by it, and nothing
// here sees the page's elements change.
export function annotationPageKey(entry: BrowserEntry, url = annotationPageUrl(entry)): string {
  const keepHash = entry.agentTab !== undefined;
  try {
    const parsed = new URL(url);
    if (!keepHash) parsed.hash = "";
    return parsed.href;
  } catch {
    return keepHash ? url : (url.split("#")[0] ?? url);
  }
}

// The page a tab's annotations are on: an agent tab's is the agent's page its
// viewer reports, not the viewer's own address.
export function annotationPageUrl(entry: BrowserEntry): string {
  if (entry.agentTab !== undefined && entry.remote?.url) return entry.remote.annotationUrl ?? entry.remote.url;
  return entry.view.webContents.getURL();
}

export function annotationSessionFor(
  entry: BrowserEntry,
): BrowserAnnotationSession | undefined {
  return entry.annotationSessions.get(annotationPageKey(entry))?.session;
}

export function storeAnnotationSession(
  entry: BrowserEntry,
  session: BrowserAnnotationSession,
): { pageKey: string; token: string } {
  const pageKey = annotationPageKey(entry, session.page.url);
  const token = randomUUID();
  // The completion token changes with every edit. Delivery progress belongs
  // to the entire draft, across edits, route changes and resubmissions.
  const deliveryId = entry.annotationSessions.get(pageKey)?.deliveryId ?? token;
  entry.annotationSessions.set(pageKey, { session, token, deliveryId });
  return { pageKey, token };
}

export function setTabAnnotating(entry: BrowserEntry, enabled: boolean): void {
  entry.annotationEnabled = enabled;
  void entry.picker?.sync();
  sendAnnotationMode(entry, annotationSessionFor(entry));
}

export function pushAnnotationState(
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  annotationSession = annotationSessionFor(entry),
): void {
  const pageKey = annotationPageKey(entry);
  const payload: BrowserAnnotationStatePayload = {
    viewId: entry.state.viewId,
    enabled: entry.annotationEnabled,
    count: annotationSession?.annotations.length ?? 0,
    screenshotCount: annotationSession?.screenshots.length ?? 0,
    hasDraft: Boolean(annotationSession?.draft),
    ...(entry.agentTab !== undefined ? { tabId: entry.tabId, pageKey } : {}),
    ...(entry.agentTab !== undefined && entry.annotationEnabled && entry.annotationPage !== pageKey ? { stale: true } : {}),
  };
  shellContents(options).send("browser:annotation:state", payload);
}

export function isSameAnnotationPage(source: string, destination: string): boolean {
  try {
    const sourceURL = new URL(source);
    const destinationURL = new URL(destination);
    sourceURL.hash = "";
    destinationURL.hash = "";
    return sourceURL.href === destinationURL.href;
  } catch {
    return source === destination;
  }
}

