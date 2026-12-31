"use client";

import { Popover, PopoverContent, PopoverTrigger } from "fumadocs-ui/components/ui/popover";
import { Fragment } from "react";
import { DESKTOP_DOWNLOADS, downloadUrl } from "@/lib/downloads";
import { AppleMark, ChevronDown, Download, LinuxMark, WindowsMark } from "./icons";

type Item = { name: string; detail: string; asset: string; platform: string };

function fileType(asset: string): string {
  return asset.slice(asset.lastIndexOf("."));
}

/** An OS's files, the main download of each build first, e.g. both disk images before the zips. */
function itemsFor(prefix: string, perFile: boolean): Item[][] {
  const builds = DESKTOP_DOWNLOADS.filter(({ platform }) => platform.startsWith(prefix));
  if (perFile) {
    return [builds.flatMap(({ platform, assets }) => assets.map(([label, asset]) => ({ name: label, detail: fileType(asset), asset, platform })))];
  }
  const depth = Math.max(...builds.map(({ assets }) => assets.length));
  return Array.from({ length: depth }, (_, index) =>
    builds.flatMap(({ platform, assets }) => {
      const file = assets[index];
      return file ? [{ name: platform.slice(prefix.length), detail: `${file[0]} · ${fileType(file[1])}`, asset: file[1], platform }] : [];
    }),
  );
}

const SYSTEMS = [
  { name: "macOS", Mark: AppleMark, sections: itemsFor("macOS ", false) },
  { name: "Windows", Mark: WindowsMark, sections: itemsFor("Windows ", false) },
  { name: "Linux", Mark: LinuxMark, sections: itemsFor("Linux ", true) },
];

/** One button per operating system, each opening a menu of its builds. */
export function InstallDownloads() {
  return (
    <div role="group" aria-label="Download the latest Orchestrator desktop release" className="docs-download-systems not-prose">
      {SYSTEMS.map(({ name, Mark, sections }) => (
        <Popover key={name}>
          <PopoverTrigger className="docs-download-system">
            <Mark />
            {name}
            <ChevronDown className="docs-download-chevron" />
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={8} className="docs-menu docs-download-menu">
            {sections.map((items, index) => (
              <Fragment key={index}>
                {index > 0 && <div className="docs-menu-separator" />}
                {items.map((item) => (
                  <a key={item.asset} href={downloadUrl(item.asset)} aria-label={`Download ${item.name}, ${item.detail}, ${item.platform}`} className="docs-menu-item">
                    <Download />
                    <span>{item.name}</span>
                    <span className="docs-download-type">{item.detail}</span>
                  </a>
                ))}
              </Fragment>
            ))}
          </PopoverContent>
        </Popover>
      ))}
    </div>
  );
}
