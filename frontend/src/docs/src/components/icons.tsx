// The desktop app's icons, so the docs draw the same glyphs. Paths are copied
// from the app's editorial set (frontend/src/renderer/components/icons/editorial.tsx,
// rules in ICONS.md); Download, Menu, Sun and Moon from Myna UI
// (@mynaui/icons-react 0.4.11, MIT) with the crop the app's `fromMyna` applies;
// Ellipsis from the app's Lucide set. Add an icon by copying it from there;
// never draw a new one here or import an icon library.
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

export const ArrowRight = icon(
  "arrow-right",
  <>
    <path d="M4.4 10H15.4" />
    <path d="M10.9 5.5L15.4 10L10.9 14.5" />
  </>,
);

export const ArrowUp = icon(
  "arrow-up",
  <>
    <path d="M10 15.6V4.6" />
    <path d="M5.5 9.1L10 4.6L14.5 9.1" />
  </>,
);

export const ChevronRight = icon("chevron-right", <path d="M7.8 5.6L12.2 10L7.8 14.4" />);

export const ChevronLeft = icon("chevron-left", <path d="M12.2 5.6L7.8 10L12.2 14.4" />);

export const FileText = icon(
  "file-text",
  <>
    <path d="M6.6 2.7H12.1L15.6 6.2V15.1C15.6 16.3 14.6 17.3 13.4 17.3H6.6C5.4 17.3 4.4 16.3 4.4 15.1V4.9C4.4 3.7 5.4 2.7 6.6 2.7Z" />
    <path d="M7.4 9.2H12.6" />
    <path d="M7.4 12.2H12.6" />
    <path d="M7.4 15.0H10.4" />
  </>,
);

export const Search = icon(
  "search",
  <>
    <circle cx="9.1" cy="9.1" r="5.6" />
    <path d="M13.2 13.2L16.75 16.75" />
  </>,
);

export const Close = icon(
  "x",
  <>
    <path d="M5.2 5.2L14.8 14.8" />
    <path d="M14.8 5.2L5.2 14.8" />
  </>,
);

export const Ellipsis = icon(
  "ellipsis",
  <>
    <circle cx="12" cy="12" r="1" />
    <circle cx="19" cy="12" r="1" />
    <circle cx="5" cy="12" r="1" />
  </>,
  "0 0 24 24",
  2,
);

export const Menu = icon("menu", <path d="M4.5 6.5h15M4.5 12h15m-15 5.5h15" />, MYNA_VIEWBOX, MYNA_STROKE);

export const Sun = icon(
  "sun",
  <path d="M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0m-4-9v2m0 14.004v2M5 12H3m18 0h-2m0-7-2 2M5 5l2 2m0 10-2 2m14 0-2-2" />,
  MYNA_VIEWBOX,
  MYNA_STROKE,
);

export const Moon = icon(
  "moon",
  <path d="M21 12.808c-.5 5.347-5.849 9.14-11.107 7.983C-.078 18.6 1.15 3.909 11.11 3 6.395 9.296 14.619 17.462 21 12.808" />,
  MYNA_VIEWBOX,
  MYNA_STROKE,
);

export const Play = icon(
  "play",
  <path d="M6.4 4.85C6.4 3.95 7.38 3.4 8.15 3.86L15.6 8.35C16.34 8.8 16.34 9.88 15.6 10.33L8.15 14.82C7.38 15.28 6.4 14.73 6.4 13.83V4.85Z" />,
);

export const SquareTerminal = icon(
  "square-terminal",
  <>
    <rect x="2.8" y="3.4" width="14.4" height="13.2" rx="2.7" />
    <path d="M6.4 8.0L8.8 10.1L6.4 12.2" />
    <path d="M10.5 12.4H13.5" />
  </>,
);

export const Bot = icon(
  "bot",
  <>
    <path d="M10 3.0V5.6" />
    <circle cx="10" cy="2.6" r="0.8" fill="currentColor" stroke="none" />
    <rect x="3.4" y="5.7" width="13.2" height="10.6" rx="3.4" />
    <path d="M7.6 10.5H7.62" strokeWidth="2.2" />
    <path d="M12.4 10.5H12.42" strokeWidth="2.2" />
    <path d="M8.1 13.3C8.7 13.8 11.3 13.8 11.9 13.3" />
  </>,
);
