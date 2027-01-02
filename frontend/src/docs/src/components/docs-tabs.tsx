"use client";

import { Children, isValidElement, useState, type ReactElement, type ReactNode } from "react";

export function Tab({ children }: { value?: string; children: ReactNode }) {
  return <>{children}</>;
}

export function Tabs({ items, children }: { items?: string[]; children: ReactNode }) {
  const tabs = Children.toArray(children).filter(isValidElement) as ReactElement<{ value?: string; children?: ReactNode }>[];
  const [active, setActive] = useState(0);
  const labels = items ?? tabs.map((tab, index) => tab.props.value ?? `Tab ${index + 1}`);

  return (
    <div className="my-6 overflow-hidden rounded-[var(--radius-card)] border border-[var(--border)] bg-card">
      <div className="not-prose flex flex-wrap gap-1 border-b border-[var(--border-subtle)] px-2 py-2">
        {labels.map((label, index) => (
          <button
            key={label}
            type="button"
            onClick={() => setActive(index)}
            aria-pressed={index === active}
            className={`h-7 rounded-[var(--radius-md)] px-2.5 text-[13px] font-medium transition-colors duration-[var(--duration-fast)] ${
              index === active ? "bg-[var(--selected)] text-foreground" : "text-muted-foreground hover:bg-[var(--hover)] hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="docs-prose docs-tab-panel prose mt-0 max-w-none px-4 py-3">
        {tabs[active]?.props.children}
      </div>
    </div>
  );
}
