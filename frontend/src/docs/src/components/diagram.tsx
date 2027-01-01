import { Children, Fragment, type CSSProperties, type ReactNode } from "react";
import { Archive, ArrowRight, Bot, Chat, Globe, GitPullRequest, Layers, LayoutDashboard, Plug, Server, Smartphone, SquareTerminal } from "./icons";

const NODE_ICONS = {
  archive: Archive,
  bot: Bot,
  chat: Chat,
  dashboard: LayoutDashboard,
  globe: Globe,
  layers: Layers,
  "pull-request": GitPullRequest,
  plug: Plug,
  server: Server,
  smartphone: Smartphone,
  terminal: SquareTerminal,
};

/** Columns of boxes joined left to right; on a phone they stack top to bottom. */
export function Diagram({ label, caption, children }: { label: string; caption?: ReactNode; children: ReactNode }) {
  const columns = Children.toArray(children);
  return (
    <figure className="docs-diagram not-prose" aria-label={label}>
      <div className="docs-diagram-grid" style={{ "--diagram-columns": columns.length } as CSSProperties}>
        {columns.map((column, index) => (
          <Fragment key={index}>
            {index > 0 && (
              <div className="docs-diagram-link" aria-hidden="true">
                <ArrowRight />
              </div>
            )}
            {column}
          </Fragment>
        ))}
      </div>
      {caption && <figcaption className="docs-diagram-caption">{caption}</figcaption>}
    </figure>
  );
}

export function DiagramColumn({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="docs-diagram-column">
      <div className="docs-diagram-column-title">{title}</div>
      <ul className="docs-diagram-nodes">{children}</ul>
    </div>
  );
}

export function DiagramNode({
  icon,
  title,
  detail,
  parts,
  primary = false,
}: {
  icon?: keyof typeof NODE_ICONS;
  title: string;
  detail?: string;
  parts?: string[];
  primary?: boolean;
}) {
  const Icon = icon && Object.hasOwn(NODE_ICONS, icon) ? NODE_ICONS[icon] : null;
  return (
    <li className="docs-diagram-node" data-primary={primary ? "" : undefined}>
      <div className="docs-diagram-node-head">
        {Icon && <Icon className="docs-diagram-node-icon" />}
        <span className="docs-diagram-node-title">{title}</span>
      </div>
      {detail && <div className="docs-diagram-node-detail">{detail}</div>}
      {parts && parts.length > 0 && (
        <ul className="docs-diagram-parts">
          {parts.map((part) => (
            <li key={part}>{part}</li>
          ))}
        </ul>
      )}
    </li>
  );
}
