"use client";

import { buttonVariants } from "fumadocs-ui/components/ui/button";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "fumadocs-ui/components/ui/popover";
import { useI18n } from "fumadocs-ui/contexts/i18n";
import type { LanguageSelectProps } from "fumadocs-ui/layouts/shared/slots/language-select";
import type { ComponentProps } from "react";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";

/**
 * The framework's language menu, except each choice also closes the menu:
 * switching languages does not navigate, so nothing else would close it.
 */
export function LanguageSelect({ className, variant = "ghost", children, ...rest }: LanguageSelectProps) {
  const context = useI18n();
  const { i18n } = useLingui();
  const label = i18n._(msg({ message: "Choose a language", context: "language switcher" }));

  return (
    <Popover>
      <PopoverTrigger
        aria-label={label}
        className={[buttonVariants({ variant }), "docs-select-trigger gap-1.5 p-1.5", className]
          .filter(Boolean)
          .join(" ")}
        {...rest}
      >
        {children}
      </PopoverTrigger>
      <PopoverContent className="docs-menu w-auto min-w-44">
        <p className="docs-menu-label">{label}</p>
        {context.locales?.map((item) => (
          <PopoverClose
            key={item.locale}
            type="button"
            className="docs-menu-item"
            aria-current={item.locale === context.locale ? "true" : undefined}
            onClick={() => context.onChange?.(item.locale)}
            // Each name is in its own language; say so for screen readers.
            lang={item.locale}
          >
            {item.name}
          </PopoverClose>
        ))}
      </PopoverContent>
    </Popover>
  );
}

/** The current language's name, marked with its own language. */
export function LanguageSelectText(props: ComponentProps<"span">) {
  const { locales, locale } = useI18n();
  return (
    <span lang={locale} {...props}>
      {locales?.find((item) => item.locale === locale)?.name}
    </span>
  );
}
