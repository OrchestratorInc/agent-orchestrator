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
    <div className="not-prose my-6 overflow-hidden rounded-[14px] border border-[var(--border)] bg-card">
      <div className="flex flex-wrap gap-1 px-2 pt-2">
        {labels.map((label, index) => (
          <button
            key={label}
            type="button"
            onClick={() => setActive(index)}
            aria-pressed={index === active}
            className={`h-8 rounded-full px-3 text-[13px] ${
              index === active ? "bg-inset text-foreground" : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="docs-prose docs-tab-panel prose mt-0 max-w-none px-4 pb-4 pt-2">
        {tabs[active]?.props.children}
      </div>
    </div>
  );
}
