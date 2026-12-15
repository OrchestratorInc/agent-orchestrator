// The desktop app's icons, so the docs draw the same glyphs. Paths are copied
// from the app's editorial set (frontend/src/renderer/components/icons/editorial.tsx,
// rules in ICONS.md) and, for Download, from Myna UI (@mynaui/icons-react
// 0.4.11, MIT) with the crop the app's `fromMyna` applies. Add an icon by
// copying it from there; never draw a new one here or import an icon library.
import type { ReactNode, SVGProps } from "react";

type IconProps = Omit<SVGProps<SVGSVGElement>, "children">;

const EDITORIAL_VIEWBOX = "1.5 1.5 17 17";
const EDITORIAL_STROKE = 1.35;
const MYNA_VIEWBOX = "1.2 1.2 21.6 21.6";
const MYNA_STROKE = 1.5 * (21.6 / 24);

function icon(name: string, paths: ReactNode, viewBox = EDITORIAL_VIEWBOX, strokeWidth = EDITORIAL_STROKE) {
  function Icon({ className, ...props }: IconProps) {
    return (
      <svg
        aria-hidden={props["aria-label"] ? undefined : true}
        xmlns="http://www.w3.org/2000/svg"
        width={16}
        height={16}
        viewBox={viewBox}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...props}
        className={["icon", `icon-${name}`, className].filter(Boolean).join(" ")}
      >
        {paths}
      </svg>
    );
  }
  Icon.displayName = `Icon(${name})`;
  return Icon;
}

export const ArrowUpRight = icon(
  "arrow-up-right",
  <>
    <path d="M5.75 14.25L14.25 5.75" />
    <path d="M7.75 5.75H14.25V12.25" />
  </>,
);

export const Check = icon("check", <path d="M4.6 10.5L8.2 14.1L15.6 6.2" />);

export const ChevronDown = icon("chevron-down", <path d="M5.6 7.8L10 12.2L14.4 7.8" />);

export const CircleAlert = icon(
  "circle-alert",
  <>
    <circle cx="10" cy="10" r="6.8" />
    <path d="M10 6.8V10.6" />
    <path d="M10 13.25H10.01" strokeWidth="2.0" />
  </>,
);

export const Copy = icon(
  "copy",
  <>
    <rect x="7.1" y="7.1" width="9.6" height="9.6" rx="2.3" />
    <path d="M7.1 12.9H5.6C4.35 12.9 3.3 11.85 3.3 10.6V5.6C3.3 4.35 4.35 3.3 5.6 3.3H10.6C11.85 3.3 12.9 4.35 12.9 5.6V7.1" />
  </>,
);

export const Download = icon(
  "download",
  <path d="M4 16.004V17a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-1M12 4.5v11m3.5-3.5L12 15.5 8.5 12" />,
  MYNA_VIEWBOX,
  MYNA_STROKE,
);

export const ExternalLink = icon(
  "external-link",
  <>
    <path d="M11.6 3.5H16.5V8.4" />
    <path d="M9.6 10.4L16.4 3.6" />
    <path d="M15.2 12.0V14.3C15.2 15.55 14.2 16.55 12.95 16.55H5.7C4.45 16.55 3.45 15.55 3.45 14.3V7.05C3.45 5.8 4.45 4.8 5.7 4.8H8.0" />
  </>,
);

export const Info = icon(
  "info",
  <>
    <circle cx="10" cy="10" r="6.8" />
    <path d="M10 9.4V13.4" />
    <path d="M10 6.75H10.01" strokeWidth="2.1" />
  </>,
);

export const TriangleAlert = icon(
  "triangle-alert",
  <>
    <path d="M8.6 3.9C9.2 2.85 10.8 2.85 11.4 3.9L16.75 13.45C17.35 14.5 16.6 15.8 15.35 15.8H4.65C3.4 15.8 2.65 14.5 3.25 13.45L8.6 3.9Z" />
    <path d="M10 7.6V10.8" />
    <path d="M10 13.25H10.01" strokeWidth="2.0" />
  </>,
);
