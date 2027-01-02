"use client";

import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";

function tableLabel(table: HTMLTableElement) {
  let heading = table.parentElement?.previousElementSibling;
  while (heading && !heading.matches("h2, h3, h4")) heading = heading.previousElementSibling;
  return (
    table.caption?.textContent ||
    heading?.textContent ||
    Array.from(table.querySelectorAll("thead th"), (th) => th.textContent).join(", ")
  );
}

export function ScrollableTable(props: ComponentPropsWithoutRef<"table">) {
  const ref = useRef<HTMLTableElement>(null);
  const [label, setLabel] = useState<string>();
  const scrollable = label !== undefined;

  useEffect(() => {
    const table = ref.current!;
    const wrapper = table.parentElement!;
    const observer = new ResizeObserver(() => {
      setLabel(wrapper.scrollWidth > wrapper.clientWidth ? tableLabel(table) : undefined);
    });
    observer.observe(wrapper);
    observer.observe(table);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className="docs-table-scroll relative overflow-auto prose-no-margin my-6"
      tabIndex={scrollable ? 0 : undefined}
      role={scrollable ? "group" : undefined}
      aria-label={label}
      onFocus={({ target, currentTarget }) => {
        if (target.matches(":focus-visible")) {
          target.scrollIntoView({ block: target === currentTarget ? "start" : "nearest", inline: "nearest" });
        }
      }}
    >
      <table ref={ref} {...props} />
    </div>
  );
}
