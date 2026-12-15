import Link from "next/link";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { Children, cloneElement, isValidElement, type ComponentPropsWithoutRef, type ReactElement, type ReactNode } from "react";
import type { MDXComponents } from "mdx/types";
import type { CodeBlockProps } from "fumadocs-ui/components/codeblock";
import { ArrowUpRight, ChevronDown, CircleAlert, Download, Info, TriangleAlert } from "./icons";
import { LocalizedCodeBlock } from "./code-block";
import { STATUS_LABEL, type PlatformStatus } from "@/lib/platform-status";
import { Tab, Tabs } from "./docs-tabs";
import { DESKTOP_DOWNLOADS, downloadUrl } from "@/lib/downloads";

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-");
}

function Heading({
  level,
  children,
  ...props
}: {
  level: 2 | 3 | 4;
  children?: ReactNode;
} & ComponentPropsWithoutRef<"h2"> &
  ComponentPropsWithoutRef<"h3"> &
  ComponentPropsWithoutRef<"h4">) {
  const id = slugify(textOf(children));
  if (level === 2) return <h2 id={id} {...props}>{children}</h2>;
  if (level === 3) return <h3 id={id} {...props}>{children}</h3>;
  return <h4 id={id} {...props}>{children}</h4>;
}

const FILE_LOGOS: Record<string, string> = {
  "claude-code": "claude-code.svg",
  claude: "claude-code.svg",
  codex: "codex.svg",
  cursor: "cursor.svg",
  opencode: "opencode.svg",
};

export function Logo({ name, size = 20, className }: { name: string; size?: number; className?: string }) {
  const key = name.toLowerCase();
  const file = FILE_LOGOS[key];
  if (file) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={`/docs/logos/${file}`}
        alt=""
        aria-hidden="true"
        className={className}
        style={{ width: size, height: size, flexShrink: 0, objectFit: "contain" }}
      />
    );
  }

  return (
    <span aria-hidden="true" className={className} style={{ width: size, height: size }}>
      <span className="grid size-full place-items-center rounded-md bg-secondary text-[0.6em] font-medium uppercase text-foreground">
        {name.charAt(0)}
      </span>
    </span>
  );
}

// One accent per meaning, from the app's palette: brand blue for notes, the
// review amber for warnings and the destructive red for errors. Each tone
// pairs its color with its own icon.
const CALLOUT_TONE: Record<string, { icon: typeof Info; frame: string; mark: string }> = {
  info: {
    icon: Info,
    frame: "border-[color-mix(in_oklab,var(--color-brand-logo)_22%,transparent)] bg-[color-mix(in_oklab,var(--color-brand-logo)_8%,transparent)]",
    mark: "text-[var(--color-brand-logo-text)]",
  },
  warn: {
    icon: TriangleAlert,
    frame: "border-[color-mix(in_oklab,var(--color-status-in-review)_24%,transparent)] bg-[color-mix(in_oklab,var(--color-status-in-review)_7%,transparent)]",
    mark: "text-[var(--color-status-in-review)]",
  },
  error: {
    icon: CircleAlert,
    frame: "border-[color-mix(in_oklab,var(--destructive)_26%,transparent)] bg-[color-mix(in_oklab,var(--destructive)_8%,transparent)]",
    mark: "text-[var(--destructive)]",
  },
};
CALLOUT_TONE.warning = CALLOUT_TONE.warn;

export function Callout({ type = "info", title, children }: { type?: string; title?: ReactNode; children: ReactNode }) {
  const tone = Object.hasOwn(CALLOUT_TONE, type) ? CALLOUT_TONE[type] : CALLOUT_TONE.info;
  const Icon = tone.icon;
  return (
    <div className={`not-prose my-6 flex gap-3 rounded-[var(--radius-control)] border px-4 py-3 ${tone.frame}`}>
      <Icon aria-hidden="true" className={`mt-0.5 size-4 shrink-0 ${tone.mark}`} />
      <div className="min-w-0 flex-1">
        {title && <div className="mb-1 text-sm font-medium text-foreground">{title}</div>}
        <div className="docs-callout-body text-sm leading-relaxed text-foreground/80">
          {children}
        </div>
      </div>
    </div>
  );
}

export function Accordions({ children, expandAll = false }: { children: ReactNode; expandAll?: boolean }) {
  const items = expandAll
    ? Children.map(children, (child) => {
        if (!isValidElement(child)) return child;
        return cloneElement(child as ReactElement<{ open?: boolean }>, { open: true });
      })
    : children;

  return (
    <div className="my-6 overflow-hidden rounded-[var(--radius-control)] border border-[var(--docs-line)]">{items}</div>
  );
}

export function Accordion({ title, children, open = false }: { title: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group border-b border-[var(--docs-line-quiet)] last:border-b-0">
      <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 text-sm font-medium text-foreground hover:bg-[var(--color-interactive-hover)] focus-visible:bg-[var(--color-interactive-hover)] focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">{title}</span>
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
        />
      </summary>
      <div className="docs-flow px-4 pb-4 text-sm text-foreground/80">{children}</div>
    </details>
  );
}

export function Steps({ children }: { children: ReactNode }) {
  return <div className="docs-steps my-8">{children}</div>;
}

export function Step({ children }: { children: ReactNode }) {
  return <div className="docs-flow">{children}</div>;
}

export function Cards({ children }: { children: ReactNode }) {
  return <div className="not-prose my-6 grid gap-3 sm:grid-cols-2">{children}</div>;
}

export function Card({
  title,
  href,
  description,
  children,
}: {
  title: string;
  href?: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  const body = (
    <>
      <span className="flex items-start gap-3">
        <span className="min-w-0 flex-1 text-sm font-medium text-foreground">{title}</span>
        {href && <ArrowUpRight aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground group-hover:text-foreground" />}
      </span>
      <span className="mt-1 block text-[0.8125rem] leading-relaxed text-muted-foreground">{description ?? children}</span>
    </>
  );
  const cls = "docs-tile group block p-4 no-underline";

  return href ? (
    <Link href={href} className={cls}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

export function PluginGrid({ children }: { children: ReactNode }) {
  return <div className="not-prose my-6 grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">{children}</div>;
}

export function PluginCard({
  name,
  logo,
  href,
  description,
  badge,
}: {
  name: string;
  logo: string;
  href: string;
  description: string;
  badge?: ReactNode;
}) {
  return (
    <Link
      href={href}
      className="docs-tile flex items-start gap-3.5 p-4 no-underline"
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--docs-fill)]">
        <Logo name={logo} size={22} />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="inline-flex items-center gap-2 text-sm font-medium text-foreground">
          {name}
          {badge}
        </span>
        <span className="text-[0.8125rem] leading-normal text-muted-foreground">{description}</span>
      </span>
    </Link>
  );
}

type Status = PlatformStatus;

// The app's status colors: ready green for supported, review amber for limited.
const STATUS_DOT: Record<Status, string> = {
  full: "bg-[var(--color-status-ready)]",
  partial: "bg-[var(--color-status-in-review)]",
  none: "bg-muted-foreground",
};

function PlatformCell({ platform, status }: { platform: "macos" | "linux" | "windows"; status: Status }) {
  const title = platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows";

  return (
    <div className="docs-tile flex min-w-0 flex-1 items-center px-4 py-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[0.8125rem] font-medium text-foreground">{title}</span>
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className={`inline-block size-1.5 rounded-full ${STATUS_DOT[status]}`} />
          {STATUS_LABEL[status]}
        </span>
      </div>
    </div>
  );
}

export function PlatformSupport({
  macos = "full",
  linux = "full",
  windows = "full",
  note,
}: {
  macos?: Status;
  linux?: Status;
  windows?: Status;
  note?: ReactNode;
}) {
  return (
    <div className="not-prose my-6">
      <div className="flex flex-wrap gap-2">
        <PlatformCell platform="macos" status={macos} />
        <PlatformCell platform="linux" status={linux} />
        <PlatformCell platform="windows" status={windows} />
      </div>
      {note && <p className="mt-2 text-[0.8125rem] text-muted-foreground">{note}</p>}
    </div>
  );
}

export function InstallDownloads() {
  const downloads = DESKTOP_DOWNLOADS;

  return (
    <div role="group" aria-label="Download the latest Orchestrator desktop release" className="not-prose my-6 grid gap-3 sm:grid-cols-2">
      {downloads.map(({ platform, assets }) => (
        <div key={platform} className="docs-tile p-4">
          <div className="text-sm font-medium text-foreground">{platform}</div>
          <div className="mt-3 flex flex-wrap gap-2">
            {assets.map(([label, asset]) => (
              <a
                key={asset}
                href={downloadUrl(asset)}
                aria-label={`${label}, ${platform}`}
                className="docs-button"
              >
                <Download />
                {label}
              </a>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    pre: (props) => <LocalizedCodeBlock {...(props as CodeBlockProps)} />,
    h2: (props) => <Heading level={2} {...props} />,
    h3: (props) => <Heading level={3} {...props} />,
    h4: (props) => <Heading level={4} {...props} />,
    Logo,
    Callout,
    Accordion,
    Accordions,
    Step,
    Steps,
    Tab,
    Tabs,
    Card,
    Cards,
    PluginCard,
    PluginGrid,
    PlatformSupport,
    InstallDownloads,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
