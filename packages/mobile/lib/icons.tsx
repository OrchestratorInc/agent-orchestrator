import type { ComponentProps } from "react";
import { Path, Svg } from "react-native-svg";
// One import per glyph, from its own module. The package root re-exports every
// icon it ships, and a barrel is not tree-shaken here by default: a production
// export that imported the root carried 4,330 modules against 2,480 on main for
// the same screens. These are the only icons the app draws.
import Activity from "lucide-react-native/icons/activity";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import TriangleAlert from "lucide-react-native/icons/triangle-alert";
import Archive from "lucide-react-native/icons/archive";
import ArrowDown from "lucide-react-native/icons/arrow-down";
import ArrowUp from "lucide-react-native/icons/arrow-up";
import ArrowUpFromLine from "lucide-react-native/icons/arrow-up-from-line";
import ArrowRight from "lucide-react-native/icons/arrow-right";
import ChevronLeft from "lucide-react-native/icons/chevron-left";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import GalleryHorizontal from "lucide-react-native/icons/gallery-horizontal";
import House from "lucide-react-native/icons/house";
import Square from "lucide-react-native/icons/square";
import ClipboardCheck from "lucide-react-native/icons/clipboard-check";
import Check from "lucide-react-native/icons/check";
import CircleCheck from "lucide-react-native/icons/circle-check";
import Circle from "lucide-react-native/icons/circle";
import Clock from "lucide-react-native/icons/clock";
import Copy from "lucide-react-native/icons/copy";
import CornerDownRight from "lucide-react-native/icons/corner-down-right";
import Delete from "lucide-react-native/icons/delete";
import Disc from "lucide-react-native/icons/disc";
import CloudDownload from "lucide-react-native/icons/cloud-download";
import Download from "lucide-react-native/icons/download";
import PenLine from "lucide-react-native/icons/pen-line";
import File from "lucide-react-native/icons/file";
import FileText from "lucide-react-native/icons/file-text";
import FileDiff from "lucide-react-native/icons/file-diff";
import ListTree from "lucide-react-native/icons/list-tree";
import Folder from "lucide-react-native/icons/folder";
import GitBranch from "lucide-react-native/icons/git-branch";
import GitMerge from "lucide-react-native/icons/git-merge";
import GitCommitHorizontal from "lucide-react-native/icons/git-commit-horizontal";
import GitPullRequest from "lucide-react-native/icons/git-pull-request";
import GitPullRequestDraft from "lucide-react-native/icons/git-pull-request-draft";
import GitPullRequestClosed from "lucide-react-native/icons/git-pull-request-closed";
import MousePointer2 from "lucide-react-native/icons/mouse-pointer-2";
import Globe from "lucide-react-native/icons/globe";
import KeyRound from "lucide-react-native/icons/key-round";
import Link from "lucide-react-native/icons/link";
import List from "lucide-react-native/icons/list";
import ListChecks from "lucide-react-native/icons/list-checks";
import Code from "lucide-react-native/icons/code";
import Eye from "lucide-react-native/icons/eye";
import ExternalLink from "lucide-react-native/icons/external-link";
import Image from "lucide-react-native/icons/image";
import Layers from "lucide-react-native/icons/layers";
import MessageSquare from "lucide-react-native/icons/message-square";
import MessageSquarePlus from "lucide-react-native/icons/message-square-plus";
import Maximize2 from "lucide-react-native/icons/maximize-2";
import Pause from "lucide-react-native/icons/pause";
import Play from "lucide-react-native/icons/play";
import ChartBar from "lucide-react-native/icons/chart-bar";
import Music from "lucide-react-native/icons/music";
import Table2 from "lucide-react-native/icons/table-2";
import Video from "lucide-react-native/icons/video";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import Trash from "lucide-react-native/icons/trash";
import MessageCircle from "lucide-react-native/icons/message-circle";
import CircleMinus from "lucide-react-native/icons/circle-minus";
import Monitor from "lucide-react-native/icons/monitor";
import MonitorCog from "lucide-react-native/icons/monitor-cog";
import MonitorOff from "lucide-react-native/icons/monitor-off";
import MonitorSmartphone from "lucide-react-native/icons/monitor-smartphone";
import RouteOff from "lucide-react-native/icons/route-off";
import Timer from "lucide-react-native/icons/timer";
import Unplug from "lucide-react-native/icons/unplug";
import Moon from "lucide-react-native/icons/moon";
import Pin from "lucide-react-native/icons/pin";
import Plus from "lucide-react-native/icons/plus";
import Power from "lucide-react-native/icons/power";
import Radio from "lucide-react-native/icons/radio";
import RefreshCw from "lucide-react-native/icons/refresh-cw";
import Search from "lucide-react-native/icons/search";
import Send from "lucide-react-native/icons/send";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import Share from "lucide-react-native/icons/share";
import Shield from "lucide-react-native/icons/shield";
import ShieldOff from "lucide-react-native/icons/shield-off";
import Shuffle from "lucide-react-native/icons/shuffle";
import Smartphone from "lucide-react-native/icons/smartphone";
import Terminal from "lucide-react-native/icons/terminal";
import Wrench from "lucide-react-native/icons/wrench";
import Info from "lucide-react-native/icons/info";
import CircleX from "lucide-react-native/icons/circle-x";
import User from "lucide-react-native/icons/user";
import WifiOff from "lucide-react-native/icons/wifi-off";
// The timeline's step marks (see stepGlyph in chat/stepGlyph.ts).
import FolderOpen from "lucide-react-native/icons/folder-open";
import FileSearch from "lucide-react-native/icons/file-search";
import CircleDot from "lucide-react-native/icons/circle-dot";
import Tag from "lucide-react-native/icons/tag";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import FilePlus from "lucide-react-native/icons/file-plus";
import FilePen from "lucide-react-native/icons/file-pen";
import ArrowRightLeft from "lucide-react-native/icons/arrow-right-left";
import FlaskConical from "lucide-react-native/icons/flask-conical";
import Package from "lucide-react-native/icons/package";
import Hammer from "lucide-react-native/icons/hammer";
import Paintbrush from "lucide-react-native/icons/paintbrush";
import Box from "lucide-react-native/icons/box";
import Database from "lucide-react-native/icons/database";
import Cloud from "lucide-react-native/icons/cloud";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import Bot from "lucide-react-native/icons/bot";
import X from "lucide-react-native/icons/x";
import { useTheme } from "./ThemeProvider";

/**
 * The app's icons, drawn from the desktop's set.
 *
 * The renderer draws every icon from Lucide, and this is the same family at the
 * same version: a glyph the desktop shows is the glyph drawn here. Call sites
 * keep the names they already use, and the map records where Lucide renamed one.
 */
export const glyphs = {
	"activity": Activity,
	"alert-circle": CircleAlert,
	"alert-triangle": TriangleAlert,
	"archive": Archive,
	"arrow-down": ArrowDown,
	"arrow-up": ArrowUp,
	"arrow-up-from-line": ArrowUpFromLine,
	"arrow-right": ArrowRight,
	"chevron-left": ChevronLeft,
	"gallery-horizontal": GalleryHorizontal,
	"more-horizontal": Ellipsis,
	"home": House,
	"square": Square,
	"bar-chart": ChartBar,
	"check": Check,
	"check-circle": CircleCheck,
	"circle": Circle,
	"clipboard-check": ClipboardCheck,
	"clock": Clock,
	"code": Code,
	"copy": Copy,
	"corner-down-right": CornerDownRight,
	"delete": Delete,
	"disc": Disc,
	"download": Download,
	"download-cloud": CloudDownload,
	"edit-3": PenLine,
	"external-link": ExternalLink,
	"eye": Eye,
	"file": File,
	"file-diff": FileDiff,
	"file-text": FileText,
	"folder": Folder,
	"git-branch": GitBranch,
	"git-commit": GitCommitHorizontal,
	"git-merge": GitMerge,
	"git-pull-request": GitPullRequest,
	"git-pull-request-draft": GitPullRequestDraft,
	"git-pull-request-closed": GitPullRequestClosed,
	"globe": Globe,
	"image": Image,
	"info": Info,
	"key": KeyRound,
	"layers": Layers,
	"link": Link,
	"list": List,
	"list-checks": ListChecks,
	"list-tree": ListTree,
	"message-circle": MessageCircle,
	"maximize-2": Maximize2,
	"message-square": MessageSquare,
	"message-square-plus": MessageSquarePlus,
	"minus-circle": CircleMinus,
	"monitor": Monitor,
	"monitor-cog": MonitorCog,
	"monitor-off": MonitorOff,
	"monitor-smartphone": MonitorSmartphone,
	"moon": Moon,
	"music": Music,
	"mouse-pointer": MousePointer2,
	"pause": Pause,
	"pin": Pin,
	"play": Play,
	"plus": Plus,
	"power": Power,
	"radio": Radio,
	"refresh-cw": RefreshCw,
	"rotate-ccw": RotateCcw,
	"route-off": RouteOff,
	"search": Search,
	"send": Send,
	"server": Server,
	"settings": Settings,
	"share": Share,
	"shield": Shield,
	"shield-off": ShieldOff,
	"shuffle": Shuffle,
	"smartphone": Smartphone,
	"table": Table2,
	"terminal": Terminal,
	"timer": Timer,
	"tool": Wrench,
	"trash-2": Trash,
	"unplug": Unplug,
	"user": User,
	"video": Video,
	"wifi-off": WifiOff,
	"x": X,
	"x-circle": CircleX,
	"folder-open": FolderOpen,
	"file-search": FileSearch,
	"circle-dot": CircleDot,
	"tag": Tag,
	"folder-plus": FolderPlus,
	"file-plus": FilePlus,
	"file-pen": FilePen,
	"arrow-right-left": ArrowRightLeft,
	"flask-conical": FlaskConical,
	"package": Package,
	"hammer": Hammer,
	"paintbrush": Paintbrush,
	"box": Box,
	"database": Database,
	"cloud": Cloud,
	"square-terminal": SquareTerminal,
	"bot": Bot,
} as const;

export type FeatherIconName = keyof typeof glyphs;

const PR_DOTS = "M15 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0M3 6a3 3 0 1 0 6 0a3 3 0 1 0-6 0";

/**
 * Lucide's own drawings of the glyphs every worker row can carry, each joined
 * into one path. Lucide mounts a native view per stroke, which was a third of
 * what a row costs to build, and a fling through a long board outran the rows.
 */
const joined: Partial<Record<FeatherIconName, string>> = {
	"alert-circle": "M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0M12 8v4M12 16h.01",
	"git-pull-request": `${PR_DOTS}M13 6h3a2 2 0 0 1 2 2v7M6 9v12`,
	"git-pull-request-draft": `${PR_DOTS}M18 6V5M18 11v-1M6 9v12`,
	"git-pull-request-closed": `${PR_DOTS}M15.5 3.5l5 5M15.5 8.5l5-5M18 11.62V15M6 9v12`,
	"git-merge": `${PR_DOTS}M6 21V9a9 9 0 0 0 9 9`,
};

/** Feather's calling convention, Lucide's drawings. */
function Icon({
	name,
	size = 24,
	color,
	style,
	...rest
}: {
	/**
	 * A known name autocompletes; a string is accepted because a few call sites
	 * carry an icon name out of data rather than a literal.
	 */
	name: FeatherIconName | (string & {}) | (number & {}) | (symbol & {});
	size?: number;
	color?: string;
	style?: ComponentProps<(typeof glyphs)[FeatherIconName]>["style"];
} & Omit<ComponentProps<(typeof glyphs)[FeatherIconName]>, "size" | "color" | "style">) {
	const t = useTheme();
	const Glyph = glyphs[name as FeatherIconName];
	if (!Glyph) return null;
	// Lucide's own default is `currentColor`, which react-native-svg resolves to
	// black: a call site that forgot a colour drew an invisible glyph on the dark
	// theme. The theme's secondary ink is what chrome glyphs use (see AppSymbol).
	const path = joined[name as FeatherIconName];
	if (path) {
		return (
			<Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color ?? t.textSecondary} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={style} {...rest}>
				<Path d={path} />
			</Svg>
		);
	}
	return <Glyph size={size} color={color ?? t.textSecondary} style={style} strokeWidth={2} {...rest} />;
}

/**
 * `Feather.glyphMap` is only ever read as a type by call sites that take an icon
 * name in their props; this keeps those signatures working unchanged.
 */
export const Feather = Object.assign(Icon, { glyphMap: {} as Record<string, number> });
