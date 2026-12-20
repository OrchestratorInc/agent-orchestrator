import Link from "next/link";
import defaultMdxComponents from "fumadocs-ui/mdx";
import { Children, cloneElement, isValidElement, type ComponentPropsWithoutRef, type ReactElement, type ReactNode } from "react";
import type { MDXComponents } from "mdx/types";
import type { CodeBlockProps } from "fumadocs-ui/components/codeblock";
import { AppleMark, ArrowRight, Bot, ChevronDown, CircleAlert, Download, Info, Play, SquareTerminal, TriangleAlert } from "./icons";
import { LocalizedCodeBlock } from "./code-block";
import { Diagram, DiagramColumn, DiagramNode } from "./diagram";
import { Annotated, Mark } from "./annotated";
import { STATUS_LABEL, type PlatformStatus } from "@/lib/platform-status";
import { Tab, Tabs } from "./docs-tabs";
import { DESKTOP_DOWNLOADS, downloadUrl } from "@/lib/downloads";
import { Actions, AgentColumns, FeatureCard, FeatureGrid, Flow, Hero, InDepth, LogoArt, Pill, Screenshot, SectionHeader, Showcase, ShowcaseItem, TerminalArt } from "./landing";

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
      <span className="grid size-full place-items-center rounded-md bg-inset text-[0.6em] font-medium uppercase text-foreground">
        {name.charAt(0)}
      </span>
    </span>
  );
}

// One colour per meaning, on the icon only: blue for notes, amber for
// warnings and red for errors, each with its own shape, on a tinted surface
// with no edge.
const CALLOUT_TONE: Record<string, { icon: typeof Info; mark: string }> = {
  info: { icon: Info, mark: "text-[var(--note)]" },
  warn: { icon: TriangleAlert, mark: "text-[var(--warning)]" },
  error: { icon: CircleAlert, mark: "text-[var(--danger)]" },
};
CALLOUT_TONE.warning = CALLOUT_TONE.warn;

export function Callout({ type = "info", title, children }: { type?: string; title?: ReactNode; children: ReactNode }) {
  const tone = Object.hasOwn(CALLOUT_TONE, type) ? CALLOUT_TONE[type] : CALLOUT_TONE.info;
  const Icon = tone.icon;
  return (
    <div className="not-prose my-6 flex gap-3 rounded-[var(--radius-card)] bg-[var(--secondary)] px-4 py-3.5">
      <Icon aria-hidden="true" className={`mt-[3px] size-4 shrink-0 ${tone.mark}`} />
      <div className="min-w-0 flex-1">
        {title && <div className="mb-1 text-[14px] font-medium leading-[22px] text-foreground">{title}</div>}
        <div className="docs-callout-body text-[14px] leading-[22px] text-body">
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
    <div className="not-prose my-6 border-t border-[var(--border-subtle)]">{items}</div>
  );
}

export function Accordion({ title, children, open = false }: { title: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group border-b border-[var(--border-subtle)]">
      <summary className="flex cursor-pointer list-none items-center gap-3 rounded-[var(--radius-control)] py-4 text-[15px] font-medium text-foreground focus-visible:outline-2 focus-visible:outline-[var(--ring)] [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">{title}</span>
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform duration-[var(--duration-moderate)] group-open:rotate-180 motion-reduce:transition-none"
        />
      </summary>
      <div className="docs-flow docs-callout-body pb-5 text-[15px] leading-6 text-body">{children}</div>
    </details>
  );
}

export function Steps({ children }: { children: ReactNode }) {
  return <div className="docs-steps">{children}</div>;
}

export function Step({ children }: { children: ReactNode }) {
  return <div className="docs-flow">{children}</div>;
}

export function Cards({ children }: { children: ReactNode }) {
  return <div className="docs-card-grid not-prose">{children}</div>;
}

const CARD_ICONS = { download: Download, play: Play, bot: Bot, terminal: SquareTerminal };

export function Card({
  title,
  href,
  description,
  icon,
  children,
}: {
  title: string;
  href?: string;
  description?: ReactNode;
  icon?: keyof typeof CARD_ICONS;
  children?: ReactNode;
}) {
  const Icon = icon ? CARD_ICONS[icon] : undefined;
  const body = (
    <>
      {Icon && (
        <span className="docs-card-icon">
          <Icon />
        </span>
      )}
      <span className="flex items-start gap-3">
        <span className="min-w-0 flex-1 text-[15px] font-medium leading-6 tracking-[-0.01em] text-foreground">{title}</span>
        {href && <ArrowRight aria-hidden="true" className="mt-1 size-4 shrink-0 text-passive transition-transform duration-[var(--duration-fast)] group-hover:translate-x-0.5 group-hover:text-foreground" />}
      </span>
      <span className="mt-1 block text-[14px] leading-[22px] text-muted-foreground">{description ?? children}</span>
    </>
  );
  const cls = "docs-card group no-underline";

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
      className="docs-tile flex items-start gap-4 px-5 py-4 no-underline"
    >
      <span className="grid size-10 shrink-0 place-items-center rounded-[var(--radius-md)] border border-[var(--border)] bg-background">
        <Logo name={logo} size={22} />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="inline-flex items-center gap-2 text-[15px] font-medium text-foreground">
          {name}
          {badge}
        </span>
        <span className="text-[14px] leading-[22px] text-muted-foreground">{description}</span>
      </span>
    </Link>
  );
}

type Status = PlatformStatus;

// The app's status colors: ready green for supported, review amber for limited.
const STATUS_DOT: Record<Status, string> = {
  full: "bg-[var(--success)]",
  partial: "bg-[var(--warning)]",
  none: "bg-muted-foreground",
};

function PlatformCell({ platform, status }: { platform: "macos" | "linux" | "windows"; status: Status }) {
  const title = platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows";

  return (
    <div className="docs-card flex min-w-0 items-center">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[15px] font-medium text-foreground">{title}</span>
        <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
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
      <div className="docs-card-grid" data-cols="3" style={{ marginBlock: 0 }}>
        <PlatformCell platform="macos" status={macos} />
        <PlatformCell platform="linux" status={linux} />
        <PlatformCell platform="windows" status={windows} />
      </div>
      {note && <p className="mt-3 text-[13px] text-muted-foreground">{note}</p>}
    </div>
  );
}

// The desktop builds grouped by operating system, as on the landing site's
// download page: the OS logo and name, then each download as a whole-row link.
// Windows and Linux logos are devicon 2.18.0 (MIT): windows11-original, and
// linux-original rendered to PNG.
type DownloadRow = { name: string; detail: string; asset: string; context: string };

const DOWNLOAD_DETAILS: Record<string, string> = {
  "macOS Apple silicon": "M1 and later",
  "macOS Intel": "Intel Macs",
  "Windows x64": "Installs for your user by default",
  AppImage: "Portable, runs on most distributions",
  "Debian / Ubuntu": "Package for apt",
  "Fedora / RHEL": "Package for dnf",
};

function downloadRows(prefix: string, perFile: boolean): DownloadRow[] {
  return DESKTOP_DOWNLOADS.filter(({ platform }) => platform.startsWith(prefix)).flatMap(({ platform, assets }) =>
    perFile
      ? assets.map(([label, asset]) => ({ name: label, detail: DOWNLOAD_DETAILS[label] ?? "", asset, context: `${label}, ${platform}` }))
      : [{ name: platform.slice(prefix.length), detail: DOWNLOAD_DETAILS[platform] ?? "", asset: assets[0]![1], context: `${assets[0]![0]}, ${platform}` }],
  );
}

/** Files besides each build's main download, such as the macOS zips. */
function extraFiles(prefix: string) {
  return DESKTOP_DOWNLOADS.filter(({ platform }) => platform.startsWith(prefix)).flatMap(({ platform, assets }) =>
    assets.slice(1).map(([label, asset]) => ({ name: platform.slice(prefix.length), label, asset, context: `${label}, ${platform}` })),
  );
}

const DOWNLOAD_GROUPS = [
  { name: "macOS", logo: <AppleMark />, rows: downloadRows("macOS ", false), extras: extraFiles("macOS ") },
  {
    name: "Windows",
    // eslint-disable-next-line @next/next/no-img-element
    logo: <img src="/docs/logos/windows.svg" alt="" width={20} height={20} />,
    rows: downloadRows("Windows ", false),
    extras: extraFiles("Windows "),
  },
  {
    name: "Linux",
    // eslint-disable-next-line @next/next/no-img-element
    logo: <img src="/docs/logos/linux.png" alt="" width={24} height={24} />,
    rows: downloadRows("Linux ", true),
    extras: [],
  },
];

function fileType(asset: string): string {
  return asset.slice(asset.lastIndexOf("."));
}

export function InstallDownloads() {
  return (
    <div role="group" aria-label="Download the latest Orchestrator desktop release" className="docs-downloads not-prose">
      {DOWNLOAD_GROUPS.map(({ name, logo, rows, extras }) => (
        <section key={name} className="docs-download-group" aria-label={name}>
          <div className="docs-download-os">
            <span className="docs-download-logo">{logo}</span>
            {name}
          </div>
          <div>
            <ul className="docs-download-rows">
              {rows.map((row) => (
                <li key={row.asset}>
                  <a href={downloadUrl(row.asset)} aria-label={`Download ${row.context}`} className="docs-download-row">
                    <span className="docs-download-build">
                      <span className="docs-download-name">{row.name}</span>
                      {row.detail && <span className="docs-download-detail">{row.detail}</span>}
                    </span>
                    <span className="docs-download-ext">{fileType(row.asset)}</span>
                    <Download className="docs-download-icon" />
                  </a>
                </li>
              ))}
            </ul>
            {extras.length > 0 && (
              <p className="docs-download-extras">
                Also as {fileType(extras[0]!.asset)}:{" "}
                {extras.map((extra, index) => (
                  <span key={extra.asset}>
                    {index > 0 && " · "}
                    <a href={downloadUrl(extra.asset)} aria-label={`Download ${extra.context}`}>
                      {extra.name}
                    </a>
                  </span>
                ))}
              </p>
            )}
          </div>
        </section>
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
    Actions,
    AgentColumns,
    FeatureCard,
    FeatureGrid,
    Annotated,
    Mark,
    Diagram,
    DiagramColumn,
    DiagramNode,
    Flow,
    Hero,
    InDepth,
    LogoArt,
    Pill,
    Screenshot,
    SectionHeader,
    Showcase,
    ShowcaseItem,
    TerminalArt,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
