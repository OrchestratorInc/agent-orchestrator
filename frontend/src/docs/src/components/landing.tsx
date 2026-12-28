"use client";

import Link from "next/link";
import { Children, type CSSProperties, isValidElement, type ReactElement, type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import harnessRows from "../../.generated/agent-harnesses.json";
import { ArrowRight, ArrowUpRight } from "./icons";

function isExternal(href: string) {
  return /^https?:\/\//.test(href);
}

type SmartLinkProps = { href: string; className?: string; children: ReactNode; "data-variant"?: string };

function SmartLink({ href, children, ...rest }: SmartLinkProps) {
  if (isExternal(href)) {
    return (
      <a href={href} target="_blank" rel="noreferrer noopener" {...rest}>
        {children}
      </a>
    );
  }
  return (
    <Link href={href} {...rest}>
      {children}
    </Link>
  );
}

const WORKS_WITH = [
  { name: "Claude Code", src: "/docs/logos/claude-code.svg" },
  { name: "Codex", src: "/docs/logos/codex.svg" },
  { name: "Cursor", src: "/docs/logos/cursor.svg" },
  { name: "OpenCode", src: "/docs/logos/opencode.svg" },
];

/** An agent's mark as a one-colour glyph, the way the landing page lists them. */
function Glyph({ src, name }: { src: string; name: string }) {
  if (!name) return <span aria-hidden="true" className="docs-glyph" style={{ "--glyph": `url(${src})` } as CSSProperties} />;
  return <span role="img" aria-label={name} className="docs-glyph" style={{ "--glyph": `url(${src})` } as CSSProperties} />;
}

/** The overview's opening: the agents it works with, the title and a lead. */
export function Hero({
  title,
  worksWith = "Works with",
  more = "more",
  agentsHref = "/plugins/agents",
  children,
}: {
  title: string;
  worksWith?: string;
  more?: string;
  agentsHref?: string;
  children: ReactNode;
}) {
  const others = Math.max(HARNESSES.size - WORKS_WITH.length, 0);
  return (
    <div className="docs-home-hero not-prose">
      <div className="docs-works-with">
        <span>{worksWith}</span>
        <span className="docs-works-with-logos">
          {WORKS_WITH.map((agent) => (
            <Glyph key={agent.name} {...agent} />
          ))}
        </span>
        {others > 0 && (
          <SmartLink href={agentsHref} className="docs-works-with-more">
            {`+${others} ${more}`}
          </SmartLink>
        )}
      </div>
      <h1 className="docs-home-title">{title}</h1>
      <div className="docs-home-lead">{children}</div>
    </div>
  );
}

export function Actions({ children }: { children: ReactNode }) {
  return <div className="docs-hero-actions not-prose">{children}</div>;
}

/** A button link: `primary` is filled, the default is a quiet surface, `text` is bare with an arrow. */
export function Pill({ href, variant, children }: { href: string; variant?: "primary" | "text"; children: ReactNode }) {
  const external = isExternal(href);
  return (
    <SmartLink href={href} className="docs-pill" data-variant={variant}>
      {children}
      {variant === "text" && (external ? <ArrowUpRight /> : <ArrowRight />)}
    </SmartLink>
  );
}

export function ShowcaseItem({ children }: { label: string; children: ReactNode }) {
  return <>{children}</>;
}

/**
 * The product on the landing page's wallpaper: a window per tab, floating
 * on the photograph and cut off by the frame's bottom edge.
 */
export function Showcase({ children }: { children: ReactNode }) {
  const items = Children.toArray(children).filter(isValidElement) as ReactElement<{ label: string; children: ReactNode }>[];
  const [active, setActive] = useState(0);
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const select = (index: number) => {
    const next = (index + items.length) % items.length;
    setActive(next);
    tabs.current[next]?.focus();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const target = { ArrowRight: active + 1, ArrowLeft: active - 1, Home: 0, End: items.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(target);
  };
  return (
    <div className="docs-stage not-prose">
      {items.length > 1 && (
        <div className="docs-stage-tabs" role="tablist" onKeyDown={onKeyDown}>
          {items.map((item, index) => (
            <button
              key={item.props.label}
              ref={(node) => {
                tabs.current[index] = node;
              }}
              id={`${id}-tab-${index}`}
              type="button"
              role="tab"
              aria-selected={index === active}
              aria-controls={`${id}-panel-${index}`}
              tabIndex={index === active ? 0 : -1}
              className="docs-stage-tab"
              onClick={() => setActive(index)}
            >
              {item.props.label}
            </button>
          ))}
        </div>
      )}
      {items.map((item, index) => (
        <div
          key={item.props.label}
          id={`${id}-panel-${index}`}
          role="tabpanel"
          aria-labelledby={items.length > 1 ? `${id}-tab-${index}` : undefined}
          hidden={index !== active}
          className="docs-stage-panel"
        >
          {item.props.children}
        </div>
      ))}
    </div>
  );
}

/** A product screenshot drawn as an app window. */
export function Screenshot({ src, alt, width, height }: { src: string; alt: string; width?: number; height?: number }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} width={width} height={height} loading="lazy" className="docs-screenshot" />
  );
}

/** A section's opening: a title, an optional line under it and a link on the right. */
export function SectionHeader({
  title,
  subtitle,
  id,
  href,
  label,
}: {
  title: string;
  subtitle?: string;
  id?: string;
  href?: string;
  label?: string;
}) {
  return (
    <div className="docs-section-header not-prose">
      <div className="min-w-0">
        <h2 id={id} className="docs-section-title">
          {title}
        </h2>
        {subtitle && <p className="docs-section-subtitle">{subtitle}</p>}
      </div>
      {href && label && (
        <SmartLink href={href} className="docs-section-link">
          {label}
          {isExternal(href) ? <ArrowUpRight /> : <ArrowRight />}
        </SmartLink>
      )}
    </div>
  );
}

export function FeatureGrid({ children }: { children: ReactNode }) {
  return <div className="docs-feature-grid not-prose">{children}</div>;
}

/**
 * A card whose top is a crop of the landing page's wallpaper with a piece of
 * the product floating on it, and whose bottom holds the title and a line.
 */
export function FeatureCard({
  title,
  description,
  href,
  image,
  alt,
  align = "start",
  children,
}: {
  title: string;
  description: ReactNode;
  href?: string;
  image?: string;
  alt?: string;
  align?: "start" | "center";
  children?: ReactNode;
}) {
  const body = (
    <>
      <div className="docs-feature-art" data-align={align}>
        {image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={image} alt={alt ?? ""} loading="lazy" className="docs-feature-image" />
        ) : (
          children
        )}
      </div>
      <div className="docs-feature-text">
        <h3 className="docs-feature-title">{title}</h3>
        <p className="docs-feature-description">{description}</p>
      </div>
    </>
  );
  return href ? (
    <SmartLink href={href} className="docs-feature-card">
      {body}
    </SmartLink>
  ) : (
    <div className="docs-feature-card">{body}</div>
  );
}

/** A terminal snippet drawn as a floating card inside a feature card. */
export function TerminalArt({ title, lines }: { title: string; lines: string[] }) {
  return (
    <div className="docs-art-card">
      <p className="docs-art-caption">{title}</p>
      <pre className="docs-art-code">
        {lines.map((line, index) => (
          <span key={index} className="block">
            {line.startsWith("$ ") ? (
              <>
                <span className="text-muted-foreground">$ </span>
                {line.slice(2)}
              </>
            ) : (
              <span className="text-muted-foreground">{line}</span>
            )}
          </span>
        ))}
      </pre>
    </div>
  );
}

/** Agent logos in a grid, drawn as a floating card inside a feature card. */
export function LogoArt({ title, logos }: { title: string; logos: { name: string; src: string }[] }) {
  return (
    <div className="docs-art-card">
      <p className="docs-art-caption">{title}</p>
      <ul className="docs-art-logos">
        {logos.map((logo) => (
          <li key={logo.name}>
            <Glyph src={logo.src} name="" />
            <span>{logo.name}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

type Harness = { id: string; terminal: boolean; chat: boolean; reviewer: boolean };
const HARNESSES = new Map((harnessRows as Harness[]).map((row) => [row.id, row]));

/**
 * Side-by-side columns of what each agent supports, read from the agent
 * catalog the daemon builds, so the overview cannot drift from it.
 */
export function AgentColumns({
  agents,
  labels = { terminal: "Terminal UI", chat: "Chat", reviewer: "Reviewer", yes: "Supported", no: "Not supported" },
  linkLabel = "Setup guide",
}: {
  agents: { id: string; name: string; href: string }[];
  labels?: { terminal: string; chat: string; reviewer: string; yes: string; no: string };
  linkLabel?: string;
}) {
  return (
    <div className="docs-columns not-prose">
      {agents.map((agent) => {
        const row = HARNESSES.get(agent.id);
        const rows: [string, boolean | undefined][] = [
          [labels.terminal, row?.terminal],
          [labels.chat, row?.chat],
          [labels.reviewer, row?.reviewer],
        ];
        return (
          <div key={agent.id} className="docs-column">
            <p className="docs-column-head">
              <span className="text-foreground">{agent.name}</span>
              <code className="docs-column-id">{agent.id}</code>
            </p>
            <dl>
              {rows.map(([label, value]) => (
                <div key={label} className="docs-column-row">
                  <dt>{label}</dt>
                  <dd data-supported={value ? "" : undefined}>{value ? labels.yes : labels.no}</dd>
                </div>
              ))}
            </dl>
            <SmartLink href={agent.href} className="docs-column-link">
              {linkLabel}
              <ArrowRight />
            </SmartLink>
          </div>
        );
      })}
    </div>
  );
}

/** The stages of a piece of work, left to right, wrapping on narrow screens. */
export function Flow({ steps }: { steps: string[] }) {
  return (
    <ol className="docs-flow-steps not-prose">
      {steps.map((step, index) => (
        <li key={step}>
          <span className="docs-flow-step">{step}</span>
          {index < steps.length - 1 && <ArrowRight className="docs-flow-arrow" />}
        </li>
      ))}
    </ol>
  );
}

/** A row of links to go deeper, under a quiet label. */
export function InDepth({ label = "In depth", links }: { label?: string; links: [string, string][] }) {
  return (
    <nav className="docs-in-depth not-prose" aria-label={label}>
      <span className="text-muted-foreground">{label}</span>
      {links.map(([text, href]) => (
        <SmartLink key={href} href={href} className="docs-in-depth-link">
          {text}
        </SmartLink>
      ))}
    </nav>
  );
}
