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
    <div className="my-6 overflow-hidden rounded-[var(--radius-control)] border border-[var(--docs-line)]">
      <div className="flex flex-wrap gap-1 border-b border-[var(--docs-line)] bg-[var(--docs-fill)] p-1">
        {labels.map((label, index) => (
          <button
            key={label}
            type="button"
            onClick={() => setActive(index)}
            aria-pressed={index === active}
            className={`h-[var(--size-control-md)] rounded-[var(--radius-md)] px-2.5 text-[0.8125rem] ${
              index === active
                ? "bg-[var(--color-interactive-active)] text-foreground"
                : "text-muted-foreground hover:bg-[var(--color-interactive-hover)] hover:text-foreground"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="prose prose-invert max-w-none px-4 py-4 prose-p:my-2 prose-pre:my-2">
        {tabs[active]?.props.children}
      </div>
    </div>
  );
}
