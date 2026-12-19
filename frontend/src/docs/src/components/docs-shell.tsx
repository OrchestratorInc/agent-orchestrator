"use client";

import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import type * as PageTree from "fumadocs-core/page-tree";
import { Popover, PopoverContent, PopoverTrigger } from "fumadocs-ui/components/ui/popover";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import { useTheme } from "next-themes";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { navLabel } from "@/i18n/ui-messages";
import { COMPANY } from "@/lib/constants";
import { buildNav, entryHas, isActiveUrl, locate, type NavEntry, type NavPage, type NavTab, type TabId } from "@/lib/nav";
import { ArrowUpRight, ChevronDown, ChevronRight, Close, Ellipsis, Menu, Moon, Search, Sun } from "./icons";
import { LanguageSelect, LanguageSelectText } from "./language-select";

type NavContextValue = { tabs: NavTab[]; pathname: string };
const NavContext = createContext<NavContextValue>({ tabs: [], pathname: "/" });

function useNav() {
  return useContext(NavContext);
}

function tabLabel(i18n: I18n, id: TabId): string {
  if (id === "docs") return i18n._(msg`Docs`);
  if (id === "guides") return navLabel(i18n, "Guides");
  return i18n._(msg({ message: "Capabilities", context: "header tab" }));
}

function groupTitle(i18n: I18n, title: string): string {
  return title === "Docs" ? i18n._(msg`Docs`) : navLabel(i18n, title);
}

function labelOf(i18n: I18n, name: ReactNode): ReactNode {
  return typeof name === "string" ? navLabel(i18n, name) : name;
}

/** The pages before and after this one, in sidebar order across the tabs. */
export function usePageNeighbours() {
  const { i18n } = useLingui();
  const { tabs, pathname } = useNav();
  return useMemo(() => {
    const pages: NavPage[] = [];
    for (const tab of tabs) {
      for (const group of tab.groups) {
        for (const entry of group.entries) {
          for (const page of entry.type === "folder" ? entry.children : [entry]) {
            if (!page.external && !pages.some((known) => known.url === page.url)) pages.push(page);
          }
        }
      }
    }
    const index = pages.findIndex((page) => isActiveUrl(page.url, pathname));
    const named = (page?: NavPage) => (page ? { url: page.url, name: labelOf(i18n, page.name) } : undefined);
    return { previous: named(index > 0 ? pages[index - 1] : undefined), next: named(index >= 0 ? pages[index + 1] : undefined) };
  }, [tabs, pathname, i18n]);
}

/** The section a page sits in, shown above its title like a breadcrumb. */
export function PageEyebrow() {
  const { i18n } = useLingui();
  const { tabs, pathname } = useNav();
  const { tab, group, category } = locate(tabs, pathname);
  const label = category ? labelOf(i18n, category.name) : group ? groupTitle(i18n, group.title) : tabLabel(i18n, tab.id);
  return <p className="docs-eyebrow">{label}</p>;
}

function SearchPill() {
  const { setOpenSearch, hotKey } = useSearchContext();
  const { i18n } = useLingui();
  return (
    <button type="button" className="docs-search-pill" onClick={() => setOpenSearch(true)} aria-label={i18n._(msg({ message: "Open search", context: "search" }))}>
      <Search className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate text-start">{i18n._(msg({ message: "Search docs", context: "search" }))}</span>
      <kbd className="docs-kbd">{hotKey.map((key, index) => <span key={index}>{key.display}</span>)}</kbd>
    </button>
  );
}

export function ThemeToggle({ className = "docs-icon-button" }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const { i18n } = useLingui();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const dark = mounted && resolvedTheme === "dark";
  return (
    <button
      type="button"
      className={className}
      onClick={() => setTheme(dark ? "light" : "dark")}
      aria-label={i18n._(msg({ message: "Switch theme", context: "header" }))}
    >
      {dark ? <Sun className="size-[18px]" /> : <Moon className="size-[17px]" />}
    </button>
  );
}

function MoreMenu() {
  const { i18n } = useLingui();
  return (
    <Popover>
      <PopoverTrigger className="docs-icon-button" aria-label={i18n._(msg({ message: "More", context: "header" }))}>
        <Ellipsis className="size-[18px]" />
      </PopoverTrigger>
      <PopoverContent align="end" className="docs-menu w-auto min-w-52">
        <a href={COMPANY.GITHUB_URL} target="_blank" rel="noreferrer noopener" className="docs-menu-item">
          GitHub
          <ArrowUpRight className="ms-auto" />
        </a>
        <a href={COMPANY.MARKETING_URL} target="_blank" rel="noreferrer noopener" className="docs-menu-item">
          {i18n._(msg`Main site`)}
          <ArrowUpRight className="ms-auto" />
        </a>
        <div className="docs-menu-separator" />
        <div className="px-1 py-1">
          <LanguageSelect className="w-full justify-between">
            <LanguageSelectText />
            <ChevronDown className="size-3.5 text-muted-foreground" />
          </LanguageSelect>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Logo({ homeUrl }: { homeUrl: string }) {
  return (
    <Link href={homeUrl} className="docs-logo" aria-label={`${COMPANY.NAME} Docs`}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/docs/ao-logo.svg" alt="" width={24} height={24} className="size-6 shrink-0" />
      <span>{COMPANY.NAME}</span>
      <span className="docs-wordmark-section">Docs</span>
    </Link>
  );
}

function Header({ homeUrl, onMenu }: { homeUrl: string; onMenu: () => void }) {
  const { i18n } = useLingui();
  const { tabs, pathname } = useNav();
  const active = locate(tabs, pathname).tab;
  const { setOpenSearch } = useSearchContext();
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    const update = () => setScrolled(window.scrollY > 4);
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, []);

  return (
    <header className="docs-header" data-scrolled={scrolled || undefined}>
      <div className="flex h-full items-center gap-4 px-5">
        <Logo homeUrl={homeUrl} />
        <nav className="docs-tabs" aria-label={i18n._(msg({ message: "Sections", context: "header" }))}>
          {tabs.map((tab) => (
            <Link key={tab.id} href={tab.url} className="docs-tab" aria-current={tab.id === active.id ? "page" : undefined}>
              {tabLabel(i18n, tab.id)}
            </Link>
          ))}
        </nav>
        <div className="docs-header-actions">
          <SearchPill />
          <ThemeToggle />
          <Link href="/installation" className="docs-cta">
            {i18n._(msg({ message: "Download", context: "header" }))}
          </Link>
          <MoreMenu />
        </div>
        <div className="docs-header-mobile">
          <button type="button" className="docs-icon-button" onClick={() => setOpenSearch(true)} aria-label={i18n._(msg({ message: "Open search", context: "search" }))}>
            <Search className="size-[18px]" />
          </button>
          <button type="button" className="docs-icon-button" onClick={onMenu} aria-label={i18n._(msg({ message: "Toggle menu", context: "mobile menu" }))}>
            <Menu className="size-5" />
          </button>
        </div>
      </div>
    </header>
  );
}

function Category({ entry, pathname }: { entry: Extract<NavEntry, { type: "folder" }>; pathname: string }) {
  const { i18n } = useLingui();
  const holdsActive = entryHas(entry, pathname);
  const [open, setOpen] = useState(holdsActive);
  useEffect(() => {
    if (holdsActive) setOpen(true);
  }, [holdsActive]);

  return (
    <li>
      <button type="button" className="docs-side-category" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span className="min-w-0 flex-1 truncate text-start">{labelOf(i18n, entry.name)}</span>
        {open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
      </button>
      {open && (
        <ul className="docs-side-pages">
          {entry.children.map((page) => (
            <li key={page.url}>
              <SideLink url={page.url} external={page.external} active={isActiveUrl(page.url, pathname)}>
                {labelOf(i18n, page.name)}
              </SideLink>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function SideLink({ url, external, active, children }: { url: string; external?: boolean; active: boolean; children: ReactNode }) {
  if (external) {
    return (
      <a href={url} target="_blank" rel="noreferrer noopener" className="docs-side-link">
        <span className="min-w-0 flex-1 truncate">{children}</span>
        <ArrowUpRight className="size-3 shrink-0" />
      </a>
    );
  }
  return (
    <Link href={url} className="docs-side-link" aria-current={active ? "page" : undefined}>
      <span className="min-w-0 flex-1">{children}</span>
    </Link>
  );
}

function SidebarTree({ tab }: { tab: NavTab }) {
  const { i18n } = useLingui();
  const { pathname } = useNav();
  return (
    <div className="flex flex-col">
      {tab.groups.map((group, index) => (
        <section key={group.title} className="docs-side-group" data-first={index === 0 || undefined}>
          <h2 className={tab.groups.length === 1 ? "sr-only" : "docs-side-title"}>{groupTitle(i18n, group.title)}</h2>
          <ul className="docs-side-list">
            {group.entries.map((entry) =>
              entry.type === "folder" ? (
                <Category key={`folder:${String(entry.name)}`} entry={entry} pathname={pathname} />
              ) : (
                <li key={entry.url}>
                  <SideLink url={entry.url} external={entry.external} active={isActiveUrl(entry.url, pathname)}>
                    {labelOf(i18n, entry.name)}
                  </SideLink>
                </li>
              ),
            )}
          </ul>
        </section>
      ))}
    </div>
  );
}

function MobileMenu({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { i18n } = useLingui();
  const { tabs, pathname } = useNav();
  const [tabId, setTabId] = useState<TabId>(locate(tabs, pathname).tab.id);
  useEffect(() => {
    if (open) setTabId(locate(tabs, pathname).tab.id);
  }, [open, tabs, pathname]);
  useEffect(() => {
    onClose();
    // Close after every navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
  if (!open) return null;
  const tab = tabs.find((item) => item.id === tabId) ?? tabs[0];

  return (
    <div className="docs-mobile-menu">
      <div className="flex items-center justify-between gap-2 px-5 pt-3">
        <div className="flex flex-wrap gap-1">
          {tabs.map((item) => (
            <button key={item.id} type="button" className="docs-chip" aria-pressed={item.id === tab.id} onClick={() => setTabId(item.id)}>
              {tabLabel(i18n, item.id)}
            </button>
          ))}
        </div>
        <button type="button" className="docs-icon-button" onClick={onClose} aria-label={i18n._(msg({ message: "Close sidebar", context: "sidebar" }))}>
          <Close className="size-[18px]" />
        </button>
      </div>
      <div className="px-3 pt-5 pb-28">
        <SidebarTree tab={tab} />
        <div className="mt-8 flex items-center gap-2">
          <ThemeToggle />
          <LanguageSelect>
            <LanguageSelectText />
            <ChevronDown className="size-3.5 text-muted-foreground" />
          </LanguageSelect>
        </div>
      </div>
    </div>
  );
}

export function DocsShell({ tree, homeUrl, children }: { tree: PageTree.Root; homeUrl: string; children: ReactNode }) {
  const { i18n } = useLingui();
  const pathname = usePathname();
  const overview = i18n._(msg({ message: "Overview", context: "sidebar" }));
  const tabs = useMemo(() => buildNav(tree, overview), [tree, overview]);
  const [menuOpen, setMenuOpen] = useState(false);
  const value = useMemo(() => ({ tabs, pathname }), [tabs, pathname]);
  const active = locate(tabs, pathname).tab;

  return (
    <NavContext.Provider value={value}>
      <Header homeUrl={homeUrl} onMenu={() => setMenuOpen((open) => !open)} />
      <MobileMenu open={menuOpen} onClose={() => setMenuOpen(false)} />
      <div className="docs-frame">
        <aside className="docs-sidebar" aria-label={tabLabel(i18n, active.id)}>
          <div className="docs-sidebar-scroll">
            <SidebarTree tab={active} />
          </div>
        </aside>
        <div className="docs-main">{children}</div>
      </div>
    </NavContext.Provider>
  );
}
