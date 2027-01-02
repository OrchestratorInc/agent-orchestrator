// App-wide icon set. Icons come from Myna UI (@mynaui/icons-react). The few
// Myna doesn't draw yet fall back to lucide at Myna's 1.5 stroke so they sit
// in the same visual family. Import icons from here, never from either
// library directly, so the whole app switches sets in one place.
//
// Every icon carries an `icon icon-<name>` class (e.g. `icon-folder-open`)
// that tests and styles can target without depending on the library.
//
// Generated from the lucide names the app used; add new icons by hand.
import { forwardRef, useId, type ForwardRefExoticComponent, type HTMLAttributes, type ReactNode, type RefAttributes, type SVGProps } from "react";
import { EDITORIAL_STROKE, EDITORIAL_VIEWBOX, editorialIcons } from "./icons/editorial";
import {
	At as MynaAt,
	ArrowLeftRight as MynaArrowLeftRight,
	ArrowUpCircle as MynaArrowUpCircle,
	ArrowUpRightSquare as MynaArrowUpRightSquare,
	BellOn as MynaBellOn,
	BookOpen as MynaBookOpen,
	Bug as MynaBug,
	Camera as MynaCamera,
	CheckCircle as MynaCheckCircle,
	CheckWaves as MynaCheckWaves,
	ChevronDown as MynaChevronDown,
	ChevronRight as MynaChevronRight,
	ChevronUp as MynaChevronUp,
	ChevronsUpDown as MynaChevronsUpDown,
	Circle as MynaCircle,
	Clock3 as MynaClock3,
	CloudSolid as MynaCloudSolid,
	Cloudy as MynaCloudy,
	Cog as MynaCog,
	Columns as MynaColumns,
	Cookie as MynaCookie,
	DangerCircle as MynaDangerCircle,
	DangerTriangle as MynaDangerTriangle,
	Download as MynaDownload,
	Eye as MynaEye,
	EyeOff as MynaEyeOff,
	File as MynaFile,
	Folder as MynaFolder,
	GitDiff as MynaGitDiff,
	GitPullRequest as MynaGitPullRequest,
	Heading1 as MynaHeading1,
	Heading2 as MynaHeading2,
	Heading3 as MynaHeading3,
	Heading4 as MynaHeading4,
	Heading5 as MynaHeading5,
	Home as MynaHome,
	Link as MynaLink,
	ListNumber as MynaListNumber,
	Lock as MynaLock,
	Maximize as MynaMaximize,
	MessageDots as MynaMessageDots,
	MessagePlus as MynaMessagePlus,
	Minimize as MynaMinimize,
	Minus as MynaMinus,
	MinusCircle as MynaMinusCircle,
	Monitor as MynaMonitor,
	MousePointer as MynaMousePointer,
	Presentation as MynaPresentation,
	Question as MynaQuestion,
	Repeat as MynaRepeat,
	Rows as MynaRows,
	Save as MynaSave,
	SearchCheck as MynaSearchCheck,
	SearchX as MynaSearchX,
	Send as MynaSend,
	Share as MynaShare,
	Shuffle as MynaShuffle,
	Sparkles as MynaSparkles,
	Spinner as MynaSpinner,
	Star as MynaStar,
	Sun as MynaSun,
	Table as MynaTable,
	Tablet as MynaTablet,
	Target as MynaTarget,
	Terminal as MynaTerminal,
	TextAlignCenter as MynaTextAlignCenter,
	TextAlignLeft as MynaTextAlignLeft,
	TextAlignRight as MynaTextAlignRight,
	TypeBold as MynaTypeBold,
	TypeItalic as MynaTypeItalic,
	TypeText as MynaTypeText,
	TypeUnderline as MynaTypeUnderline,
	Upload as MynaUpload,
	User as MynaUser,
	VolumeHigh as MynaVolumeHigh,
	VolumeX as MynaVolumeX,
	Building as MynaBuilding,
	Mail as MynaMail,
	SearchMinus as MynaSearchMinus,
	SearchPlus as MynaSearchPlus,
	UserPlus as MynaUserPlus,
	Video as MynaVideo,
	X as MynaX,
	XCircle as MynaXCircle,
	Zap as MynaZap,
	Filter as MynaFilter,
	SelectMultiple as MynaSelectMultiple,
	Music as MynaMusic,
	Database as MynaDatabase,
	ChartBar as MynaChartBar,
	Menu as MynaMenu,
	DotsVertical as MynaDotsVertical,
	Edit as MynaEdit,
} from "@mynaui/icons-react";
import {
	ArrowDownUp as LucideArrowDownUp,
	AudioLines as LucideAudioLines,
	FileText as LucideFileText,
	Globe as LucideGlobe,
	Search as LucideSearch,
	SquareTerminal as LucideSquareTerminal,
	Wrench as LucideWrench,
	BellOff as LucideBellOff,
	CaseSensitive as LucideCaseSensitive,
	CheckCheck as LucideCheckCheck,
	ClipboardCheck as LucideClipboardCheck,
	DecimalsArrowLeft as LucideDecimalsArrowLeft,
	DecimalsArrowRight as LucideDecimalsArrowRight,
	Eraser as LucideEraser,
	FileCode2 as LucideFileCode2,
	FileJson2 as LucideFileJson2,
	FilePen as LucideFilePen,
	Frame as LucideFrame,
	Pipette as LucidePipette,
	Shapes as LucideShapes,
	SquareRoundCorner as LucideSquareRoundCorner,
	TextAlignJustify as LucideTextAlignJustify,
	FolderTree as LucideFolderTree,
	Folders as LucideFolders,
	GitFork as LucideGitFork,
	ChartGantt as LucideChartGantt,
	ListTree as LucideListTree,
	GitPullRequestClosed as LucideGitPullRequestClosed,
	GitPullRequestDraft as LucideGitPullRequestDraft,
	Import as LucideImport,
	Laptop as LucideLaptop,
	ListChevronsDownUp as LucideListChevronsDownUp,
	ListChevronsUpDown as LucideListChevronsUpDown,
	MessageSquareDiff as LucideMessageSquareDiff,
	MessageSquareQuote as LucideMessageSquareQuote,
	MonitorCog as LucideMonitorCog,
	MonitorSmartphone as LucideMonitorSmartphone,
	NotebookPen as LucideNotebookPen,
	Pilcrow as LucidePilcrow,
	QrCode as LucideQrCode,
	Quote as LucideQuote,
	Regex as LucideRegex,
	Smile as LucideSmile,
	RotateCcw as LucideRotateCcw,
	ScanSearch as LucideScanSearch,
	Sheet as LucideSheet,
	Cpu as LucideCpu,
	Split as LucideSplit,
	StickyNote as LucideStickyNote,
	Strikethrough as LucideStrikethrough,
	WifiOff as LucideWifiOff,
	Network as LucideNetwork,
	Workflow as LucideWorkflow,
	WrapText as LucideWrapText,
	Ungroup as LucideUngroup,
	Ellipsis as LucideEllipsis,
	GalleryHorizontal as LucideGalleryHorizontal,
	EllipsisVertical as LucideEllipsisVertical,
	GripVertical as LucideGripVertical,
	Lightbulb as LucideLightbulb,
	Sigma as LucideSigma,
	Pause as LucidePause,
	type LucideIcon as LucideComponent,
	MessageCircleQuestionMark as LucideMessageCircleQuestionMark,
} from "lucide-react";
import { cn } from "../lib/utils";

export type AppIconProps = Omit<SVGProps<SVGSVGElement>, "ref"> & {
	size?: number | string;
	strokeWidth?: number | string;
	/** Lucide-only; accepted for compatibility and ignored by Myna icons. */
	absoluteStrokeWidth?: boolean;
};
export type AppIcon = ForwardRefExoticComponent<AppIconProps & RefAttributes<SVGSVGElement>>;

const STROKE = 1.5;

// Myna draws inside an 18-unit frame (3-21) while lucide uses 20 (2-22), so
// at the same CSS size Myna glyphs read about 10% smaller than lucide ones.
// Crop the viewBox to Myna's frame so both libraries render at one optical
// size, and thin the stroke by the same ratio so line weight stays at 1.5px
// per 24px. Glyphs that already fill the box (wide clouds, messages) opt out.
const MYNA_CROP = 21.6 / 24;
const MYNA_VIEWBOX = "1.2 1.2 21.6 21.6";

type MynaComponent = (props: Record<string, unknown>) => unknown;

function fromMyna(Icon: MynaComponent, name: string, frame: "crop" | "full" = "crop"): AppIcon {
	const Component = Icon as unknown as ForwardRefExoticComponent<Record<string, unknown> & RefAttributes<SVGSVGElement>>;
	const scale = frame === "crop" ? MYNA_CROP : 1;
	const Wrapped = forwardRef<SVGSVGElement, AppIconProps>(({ absoluteStrokeWidth: _ignored, className, strokeWidth, ...rest }, ref) => (
		<Component
			aria-hidden={rest["aria-label"] ? undefined : true}
			{...(frame === "crop" ? { viewBox: MYNA_VIEWBOX } : {})}
			{...rest}
			className={cn("icon", `icon-${name}`, className)}
			ref={ref}
			strokeWidth={Number(strokeWidth ?? STROKE) * scale}
		/>
	));
	Wrapped.displayName = `Icon(${name})`;
	return Wrapped;
}

function fromLucide(Icon: LucideComponent, name: string): AppIcon {
	const Wrapped = forwardRef<SVGSVGElement, AppIconProps>(({ className, strokeWidth, ...rest }, ref) => (
		<Icon {...rest} className={cn("icon", `icon-${name}`, className)} ref={ref} strokeWidth={strokeWidth ?? STROKE} />
	));
	Wrapped.displayName = `Icon(${name})`;
	return Wrapped;
}

function fromEditorial(render: () => ReactNode, name: string): AppIcon {
	const Wrapped = forwardRef<SVGSVGElement, AppIconProps>(({ absoluteStrokeWidth: _ignored, className, size, strokeWidth, ...rest }, ref) => (
		<svg
			aria-hidden={rest["aria-label"] ? undefined : true}
			xmlns="http://www.w3.org/2000/svg"
			width={size ?? 20}
			height={size ?? 20}
			viewBox={EDITORIAL_VIEWBOX}
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth !== undefined ? Number(strokeWidth) * (EDITORIAL_STROKE / STROKE) : EDITORIAL_STROKE}
			strokeLinecap="round"
			strokeLinejoin="round"
			{...rest}
			className={cn("icon", `icon-${name}`, className)}
			ref={ref}
		>
			{render()}
		</svg>
	));
	Wrapped.displayName = `Icon(${name})`;
	return Wrapped;
}


export const Activity = fromEditorial(editorialIcons.Activity, "activity");
export const AlertCircle = fromMyna(MynaDangerCircle, "circle-alert");
export const AlertTriangle = fromEditorial(editorialIcons.AlertTriangle, "triangle-alert");
export const Archive = fromEditorial(editorialIcons.Archive, "archive");
export const ArrowDown = fromEditorial(editorialIcons.ArrowDown, "arrow-down");
export const ArrowLeft = fromEditorial(editorialIcons.ArrowLeft, "arrow-left");
export const ArrowLeftRight = fromMyna(MynaArrowLeftRight, "arrow-left-right");
export const ArrowRight = fromEditorial(editorialIcons.ArrowRight, "arrow-right");
export const ArrowRightLeft = fromEditorial(editorialIcons.ArrowRightLeft, "arrow-right-left");
export const ArrowUp = fromEditorial(editorialIcons.ArrowUp, "arrow-up");
export const ArrowUpFromLine = fromMyna(MynaUpload, "arrow-up-from-line");
export const ArrowUpRight = fromEditorial(editorialIcons.ArrowUpRight, "arrow-up-right");
export const AtSign = fromMyna(MynaAt, "at-sign");
export const AudioLines = fromLucide(LucideAudioLines, "audio-lines");
export const BadgeCheck = fromMyna(MynaCheckWaves, "badge-check", "full");
export const Ban = fromEditorial(editorialIcons.Ban, "ban");
export const Bell = fromEditorial(editorialIcons.Bell, "bell");
export const BellRing = fromMyna(MynaBellOn, "bell-ring");
export const BellOff = fromLucide(LucideBellOff, "bell-off");
export const Bold = fromMyna(MynaTypeBold, "bold", "full");
export const BookOpen = fromMyna(MynaBookOpen, "book-open");
export const Bot = fromEditorial(editorialIcons.Bot, "bot");
export const Box = fromEditorial(editorialIcons.Box, "box");
export const Brain = fromEditorial(editorialIcons.Brain, "brain");
export const Bug = fromMyna(MynaBug, "bug");
export const CalendarClock = fromEditorial(editorialIcons.CalendarClock, "calendar-clock");
export const Camera = fromMyna(MynaCamera, "camera");
export const CaseSensitive = fromLucide(LucideCaseSensitive, "case-sensitive");
export const Check = fromEditorial(editorialIcons.Check, "check");
export const ChartBar = fromMyna(MynaChartBar, "chart-bar");
export const CheckCheck = fromLucide(LucideCheckCheck, "check-check");
export const CheckCircle2 = fromMyna(MynaCheckCircle, "circle-check");
export const ChevronDown = fromEditorial(editorialIcons.ChevronDown, "chevron-down");
export const ChevronDownIcon = fromMyna(MynaChevronDown, "chevron-down", "full");
export const ChevronLeft = fromEditorial(editorialIcons.ChevronLeft, "chevron-left");
export const ChevronRight = fromEditorial(editorialIcons.ChevronRight, "chevron-right");
export const ChevronRightIcon = fromMyna(MynaChevronRight, "chevron-right", "full");
export const ChevronUp = fromMyna(MynaChevronUp, "chevron-up", "full");
export const ChevronUpIcon = fromMyna(MynaChevronUp, "chevron-up", "full");
export const ChevronsUpDown = fromMyna(MynaChevronsUpDown, "chevrons-up-down", "full");
export const Circle = fromMyna(MynaCircle, "circle");
export const CircleAlert = fromEditorial(editorialIcons.CircleAlert, "circle-alert");
export const CircleArrowUp = fromMyna(MynaArrowUpCircle, "circle-arrow-up");
export const CircleCheck = fromEditorial(editorialIcons.CircleCheck, "circle-check");
export const CircleDashed = fromEditorial(editorialIcons.CircleDashed, "circle-dashed");
export const CircleHelp = fromEditorial(editorialIcons.CircleHelp, "circle-help");
export const Cpu = fromLucide(LucideCpu, "cpu");
export const QuestionMark = fromMyna(MynaQuestion, "question-mark");
export const CircleMinus = fromMyna(MynaMinusCircle, "circle-minus");
export const CircleStop = fromEditorial(editorialIcons.CircleStop, "circle-stop");
export const CircleX = fromMyna(MynaXCircle, "circle-x");
export const ClipboardCheck = fromLucide(LucideClipboardCheck, "clipboard-check");
export const Clock = fromEditorial(editorialIcons.Clock, "clock");
export const Clock3 = fromMyna(MynaClock3, "clock-3");
// Myna's plain Cloud is an open arc that reads as clipped; Cloudy is closed.
export const Cloud = fromMyna(MynaCloudy, "cloud", "full");
// Filled single cloud for the small Cloud mark on rows; solid glyphs ignore stroke.
export const CloudFilled = fromMyna(MynaCloudSolid, "cloud-filled", "full");
export const Code2 = fromEditorial(editorialIcons.Code2, "code-xml");
export const Coffee = fromEditorial(editorialIcons.Coffee, "coffee");
export const Columns2 = fromMyna(MynaColumns, "columns-2");
export const Cookie = fromMyna(MynaCookie, "cookie");
export const CircleDot = fromEditorial(editorialIcons.CircleDot, "circle-dot");
export const Copy = fromEditorial(editorialIcons.Copy, "copy");
export const Database = fromMyna(MynaDatabase, "database");
export const CornerDownLeft = fromEditorial(editorialIcons.CornerDownLeft, "corner-down-left");
export const CornerDownRight = fromEditorial(editorialIcons.CornerDownRight, "corner-down-right");
export const CornerUpRight = fromEditorial(editorialIcons.CornerUpRight, "corner-up-right");
export const CreditCard = fromEditorial(editorialIcons.CreditCard, "credit-card");
export const Download = fromMyna(MynaDownload, "download");
export const Ellipsis = fromLucide(LucideEllipsis, "ellipsis");
export const Eraser = fromLucide(LucideEraser, "eraser");
export const ExternalLink = fromEditorial(editorialIcons.ExternalLink, "external-link");
export const Eye = fromMyna(MynaEye, "eye", "full");
export const EyeOff = fromMyna(MynaEyeOff, "eye-off", "full");
export const File = fromMyna(MynaFile, "file");
export const FileCode2 = fromLucide(LucideFileCode2, "file-code-2");
export const FileDiff = fromEditorial(editorialIcons.FileDiff, "file-diff");
export const FileIcon = fromMyna(MynaFile, "file");
export const FileJson2 = fromLucide(LucideFileJson2, "file-json-2");
export const FilePen = fromEditorial(editorialIcons.FilePen, "file-pen");
export const FilePlus = fromEditorial(editorialIcons.FilePlus, "file-plus");
export const FileSearch = fromEditorial(editorialIcons.FileSearch, "file-search");
export const FileText = fromEditorial(editorialIcons.FileText, "file-text");
export const Filter = fromMyna(MynaFilter, "filter");
export const FlaskConical = fromEditorial(editorialIcons.FlaskConical, "flask-conical");
export const Folder = fromEditorial(editorialIcons.Folder, "folder");
export const FolderClosed = fromMyna(MynaFolder, "folder-closed");
export const FolderGit2 = fromEditorial(editorialIcons.FolderGit2, "folder-git-2");
export const FolderOpen = fromEditorial(editorialIcons.FolderOpen, "folder-open");
export const FolderPlus = fromEditorial(editorialIcons.FolderPlus, "folder-plus");
export const FolderTree = fromLucide(LucideFolderTree, "folder-tree");
export const Folders = fromLucide(LucideFolders, "folders");
export const Frame = fromLucide(LucideFrame, "frame");
export const GalleryHorizontal = fromLucide(LucideGalleryHorizontal, "gallery-horizontal");
export const Gauge = fromEditorial(editorialIcons.Gauge, "gauge");
export const GitBranch = fromEditorial(editorialIcons.GitBranch, "git-branch");
export const GitCommitHorizontal = fromEditorial(editorialIcons.GitCommitHorizontal, "git-commit-horizontal");
export const GitCompareArrows = fromMyna(MynaGitDiff, "git-compare-arrows");
export const GitFork = fromLucide(LucideGitFork, "git-fork");
export const ChartGantt = fromLucide(LucideChartGantt, "chart-gantt");
export const ListTree = fromLucide(LucideListTree, "list-tree");
export const GitMerge = fromEditorial(editorialIcons.GitMerge, "git-merge");
export const GitPullRequest = fromEditorial(editorialIcons.GitPullRequest, "git-pull-request");
export const GitPullRequestArrow = fromMyna(MynaGitPullRequest, "git-pull-request-arrow");
export const GitPullRequestClosed = fromLucide(LucideGitPullRequestClosed, "git-pull-request-closed");
export const GitPullRequestDraft = fromLucide(LucideGitPullRequestDraft, "git-pull-request-draft");
export const Globe = fromEditorial(editorialIcons.Globe, "globe");
export const GripVertical = fromLucide(LucideGripVertical, "grip-vertical");
export const GripVerticalIcon = fromLucide(LucideGripVertical, "grip-vertical");
export const Lightbulb = fromLucide(LucideLightbulb, "lightbulb");
export const Sigma = fromLucide(LucideSigma, "sigma");
export const Hand = fromEditorial(editorialIcons.Hand, "hand");
export const Heading1 = fromMyna(MynaHeading1, "heading-1", "full");
export const Heading2 = fromMyna(MynaHeading2, "heading-2");
export const Heading3 = fromMyna(MynaHeading3, "heading-3");
export const Heading4 = fromMyna(MynaHeading4, "heading-4");
export const Heading5 = fromMyna(MynaHeading5, "heading-5");
export const Hammer = fromEditorial(editorialIcons.Hammer, "hammer");

// The mark on a chat run's header, by the kind of step it holds most of. Lucide,
// like the header's file-edit mark, so the set reads as one family.
export const RunKindEdit = fromLucide(LucideFilePen, "run-kind-edit");
export const RunKindExecute = fromLucide(LucideSquareTerminal, "run-kind-execute");
export const RunKindFetch = fromLucide(LucideGlobe, "run-kind-fetch");
export const RunKindOther = fromLucide(LucideWrench, "run-kind-other");
export const RunKindRead = fromLucide(LucideFileText, "run-kind-read");
export const RunKindSearch = fromLucide(LucideSearch, "run-kind-search");
export const ToolQuestion = fromLucide(LucideMessageCircleQuestionMark, "tool-question");

// Marks on a chat tool box's header: a call's JSON (arguments, result) and its text output.
export const ToolBoxJson = fromEditorial(editorialIcons.ToolBoxJson, "tool-box-json");
export const ToolBoxText = fromEditorial(editorialIcons.ToolBoxText, "tool-box-text");
export const History = fromEditorial(editorialIcons.History, "history");
export const Hourglass = fromEditorial(editorialIcons.Hourglass, "hourglass");
export const House = fromMyna(MynaHome, "house");
export const Image = fromEditorial(editorialIcons.Image, "image");
export const Import = fromLucide(LucideImport, "import");
export const Info = fromEditorial(editorialIcons.Info, "info");
export const Italic = fromMyna(MynaTypeItalic, "italic", "full");
export const KeyRound = fromEditorial(editorialIcons.KeyRound, "key-round");
export const Keyboard = fromEditorial(editorialIcons.Keyboard, "keyboard");
export const Laptop = fromLucide(LucideLaptop, "laptop");
export const LayoutDashboard = fromEditorial(editorialIcons.LayoutDashboard, "layout-dashboard");
export const LayoutGrid = fromEditorial(editorialIcons.LayoutGrid, "layout-grid");
export const Link = fromMyna(MynaLink, "link");
export const Link2 = fromMyna(MynaLink, "link-2");
export const List = fromEditorial(editorialIcons.List, "list");
export const ListChecks = fromEditorial(editorialIcons.ListChecks, "list-checks");
export const ListChevronsDownUp = fromLucide(LucideListChevronsDownUp, "list-chevrons-down-up");
export const ListChevronsUpDown = fromLucide(LucideListChevronsUpDown, "list-chevrons-up-down");
export const ArrowDownUp = fromLucide(LucideArrowDownUp, "arrow-down-up");
export const ListOrdered = fromMyna(MynaListNumber, "list-ordered");
export const ListTodo = fromEditorial(editorialIcons.ListTodo, "list-todo");
export const Loader2 = fromEditorial(editorialIcons.Loader2, "loader-circle");
export const LoaderCircle = fromMyna(MynaSpinner, "loader-circle");
export const Lock = fromMyna(MynaLock, "lock");
export const LogIn = fromEditorial(editorialIcons.LogIn, "log-in");
export const LogOut = fromEditorial(editorialIcons.LogOut, "log-out");
export const Maximize2 = fromMyna(MynaMaximize, "maximize-2");
export const MessageSquare = fromEditorial(editorialIcons.Chat, "message-square");
export const MessageSquareDiff = fromLucide(LucideMessageSquareDiff, "message-square-diff");
export const MessageSquareDot = fromMyna(MynaMessageDots, "message-square-dot", "full");
export const MessageSquarePlus = fromMyna(MynaMessagePlus, "message-square-plus", "full");
export const MessageSquareQuote = fromLucide(LucideMessageSquareQuote, "message-square-quote");
export const Mic = fromEditorial(editorialIcons.Mic, "mic");
export const Minimize2 = fromMyna(MynaMinimize, "minimize-2");
export const Minus = fromMyna(MynaMinus, "minus");
export const Monitor = fromMyna(MynaMonitor, "monitor");
export const MonitorCog = fromLucide(LucideMonitorCog, "monitor-cog");
export const MonitorSmartphone = fromLucide(LucideMonitorSmartphone, "monitor-smartphone");
export const MoreHorizontal = fromLucide(LucideEllipsis, "ellipsis");
export const MessagesSquare = fromEditorial(editorialIcons.MessagesSquare, "messages-square");
export const MoreVertical = fromLucide(LucideEllipsisVertical, "ellipsis-vertical");
export const Music = fromMyna(MynaMusic, "music");
export const MousePointer2 = fromMyna(MynaMousePointer, "mouse-pointer-2", "full");
export const MousePointerClick = fromEditorial(editorialIcons.MousePointerClick, "mouse-pointer-click");
export const NotebookPen = fromLucide(LucideNotebookPen, "notebook-pen");
export const PanelLeft = fromEditorial(editorialIcons.PanelLeft, "panel-left");
export const PanelLeftIcon = fromEditorial(editorialIcons.PanelLeft, "panel-left");
export const PanelRight = fromEditorial(editorialIcons.PanelRight, "panel-right");
export const Paperclip = fromEditorial(editorialIcons.Paperclip, "paperclip");
export const Paintbrush = fromEditorial(editorialIcons.Paintbrush, "paintbrush");
export const Pause = fromLucide(LucidePause, "pause");
export const Pencil = fromEditorial(editorialIcons.Pencil, "pencil");
export const PencilLine = fromEditorial(editorialIcons.PencilLine, "pencil-line");
export const Pilcrow = fromLucide(LucidePilcrow, "pilcrow");
export const Pin = fromEditorial(editorialIcons.Pin, "pin");
export const PinOff = fromEditorial(editorialIcons.PinOff, "pin-off");
export const Play = fromEditorial(editorialIcons.Play, "play");
export const Plug = fromEditorial(editorialIcons.Plug, "plug");
export const WifiOff = fromLucide(LucideWifiOff, "wifi-off");
export const Network = fromLucide(LucideNetwork, "network");
export const Plus = fromEditorial(editorialIcons.Plus, "plus");
export const Presentation = fromMyna(MynaPresentation, "presentation");
export const QrCode = fromLucide(LucideQrCode, "qr-code");
export const Quote = fromLucide(LucideQuote, "quote");
export const RefreshCw = fromEditorial(editorialIcons.RefreshCw, "refresh-cw");
export const Regex = fromLucide(LucideRegex, "regex");
export const Smile = fromLucide(LucideSmile, "smile");
export const Repeat = fromMyna(MynaRepeat, "repeat");
export const RotateCcw = fromLucide(LucideRotateCcw, "rotate-ccw");
export const RotateCw = fromEditorial(editorialIcons.RotateCw, "rotate-cw");
export const Rows3 = fromMyna(MynaRows, "rows-3");
export const Save = fromMyna(MynaSave, "save");
export const ScanSearch = fromLucide(LucideScanSearch, "scan-search");
export const ScrollText = fromEditorial(editorialIcons.ScrollText, "scroll-text");
export const Search = fromEditorial(editorialIcons.Search, "search");
export const SelectMultiple = fromMyna(MynaSelectMultiple, "select-multiple");
export const SearchCheck = fromMyna(MynaSearchCheck, "search-check");
export const SearchX = fromMyna(MynaSearchX, "search-x");
export const Send = fromMyna(MynaSend, "send");
export const Server = fromEditorial(editorialIcons.Server, "server");
export const Settings = fromEditorial(editorialIcons.Settings, "settings");
export const Settings2 = fromEditorial(editorialIcons.Settings2, "settings-2");
export const Share = fromMyna(MynaShare, "share");
export const Share2 = fromEditorial(editorialIcons.Share2, "share-2");
export const Sheet = fromLucide(LucideSheet, "sheet");
export const ShieldAlert = fromEditorial(editorialIcons.ShieldAlert, "shield-alert");
export const ShieldCheck = fromEditorial(editorialIcons.ShieldCheck, "shield-check");
export const ShieldQuestion = fromEditorial(editorialIcons.ShieldQuestion, "shield-question");
export const ShieldX = fromEditorial(editorialIcons.ShieldX, "shield-x");
export const Shuffle = fromMyna(MynaShuffle, "shuffle");
export const SlidersHorizontal = fromEditorial(editorialIcons.SlidersHorizontal, "sliders-horizontal");
/** Slack's mark, in the text colour. */
export const Slack = fromEditorial(() => <path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z" fill="currentColor" stroke="none" transform="translate(3 3) scale(0.5833)" />, "slack");
export const Smartphone = fromEditorial(editorialIcons.Smartphone, "smartphone");
export const Split = fromLucide(LucideSplit, "split");
export const Square = fromEditorial(editorialIcons.Square, "square");
export const SquareArrowOutUpRight = fromMyna(MynaArrowUpRightSquare, "square-arrow-out-up-right");
export const SquareTerminal = fromEditorial(editorialIcons.SquareTerminal, "square-terminal");
export const Star = fromMyna(MynaStar, "star");
export const StickyNote = fromLucide(LucideStickyNote, "sticky-note");
export const Strikethrough = fromLucide(LucideStrikethrough, "strikethrough");
export const Sun = fromMyna(MynaSun, "sun");
export const Table2 = fromMyna(MynaTable, "table-2");
export const Tablet = fromMyna(MynaTablet, "tablet");
export const Tag = fromEditorial(editorialIcons.Tag, "tag");
export const Target = fromMyna(MynaTarget, "target");
export const TerminalSquare = fromMyna(MynaTerminal, "square-terminal");
export const Trash2 = fromEditorial(editorialIcons.Trash2, "trash-2");
export const TriangleAlert = fromMyna(MynaDangerTriangle, "triangle-alert");
export const Redo2 = fromEditorial(editorialIcons.Redo2, "redo-2");
export const Undo2 = fromEditorial(editorialIcons.Undo2, "undo-2");
export const User = fromEditorial(editorialIcons.User, "user");
export const UserRound = fromMyna(MynaUser, "user-round");
export const Users = fromEditorial(editorialIcons.Users, "users");
export const Volume2 = fromMyna(MynaVolumeHigh, "volume-2");
export const VolumeX = fromMyna(MynaVolumeX, "volume-x");
export const Video = fromMyna(MynaVideo, "video");
export const VolumeOff = fromMyna(MynaVolumeX, "volume-off");
export const VolumeOn = fromMyna(MynaVolumeHigh, "volume-on");
export const WandSparkles = fromMyna(MynaSparkles, "wand-sparkles");
export const Workflow = fromLucide(LucideWorkflow, "workflow");
export const WrapText = fromLucide(LucideWrapText, "wrap-text");
export const Wrench = fromEditorial(editorialIcons.Wrench, "wrench");
export const X = fromEditorial(editorialIcons.X, "x");
export const XCircle = fromMyna(MynaXCircle, "xcircle");
export const XIcon = fromMyna(MynaX, "x", "full");
export const Zap = fromMyna(MynaZap, "zap");

// Myna's bolt, drawn in front of the agent.
const BOLT = "M12.748 3.572c.059-.503-.532-.777-.835-.388L4.111 13.197c-.258.33-.038.832.364.832h6.988c.285 0 .506.267.47.57l-.68 5.83c-.06.502.53.776.834.387l7.802-10.013c.258-.33.038-.832-.364-.832h-6.988c-.285 0-.506-.267-.47-.57z";
// How far right of Zap's place the bolt sits, in Myna's units: past the agent's right eye.
const AGENT_BOLT_OFFSET = 13.6;
const AGENT_ZAP_WIDTH = 20 + AGENT_BOLT_OFFSET + 0.9 - 1.2;

/**
 * Claude Code's Ultracode, which runs many agents: the agent (Bot's robot) with a bolt as big as Fast
 * mode's standing in front of its right side. It is wider than tall, so give it a height and let the
 * width follow (h-3.5 w-auto). The agent is cut away around the bolt, and only the bolt fills when
 * the icon is filled, so the agent keeps its face.
 */
export const AgentZap: AppIcon = forwardRef<SVGSVGElement, AppIconProps>(({ absoluteStrokeWidth: _ignored, className, strokeWidth, size, style, ...rest }, ref) => {
	// React's ids hold characters (":", "«") a url(#…) reference cannot name, which would hide the agent.
	const mask = `agent-zap-${useId().replace(/[^\w-]/g, "")}`;
	const stroke = Number(strokeWidth ?? STROKE) * MYNA_CROP;
	const bolt = `translate(${AGENT_BOLT_OFFSET} 0)`;
	return (
		<svg
			ref={ref}
			xmlns="http://www.w3.org/2000/svg"
			{...(size === undefined ? {} : { height: size })}
			viewBox={`1.2 1.2 ${AGENT_ZAP_WIDTH} 21.6`}
			fill="none"
			stroke="currentColor"
			strokeWidth={stroke}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden={rest["aria-label"] ? undefined : true}
			style={{ aspectRatio: `${AGENT_ZAP_WIDTH} / 21.6`, ...style }}
			{...rest}
			className={cn("icon", className)}
		>
			<mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="40" height="24">
				{/* oxlint-disable-next-line shadcn/no-raw-colors -- mask luminance: white keeps the bot, black cuts the bolt */}
				<rect x="0" y="0" width="40" height="24" fill="white" />
				{/* oxlint-disable-next-line shadcn/no-raw-colors -- mask luminance: white keeps the bot, black cuts the bolt */}
				<path d={BOLT} transform={bolt} fill="black" stroke="black" strokeWidth={stroke * 3} />
			</mask>
			{/* Lucide's bot. Its own fill="none" keeps it an outline when the icon is filled. */}
			<g mask={`url(#${mask})`} fill="none">
				<path d="M12 8V4H8" />
				<rect width="16" height="12" x="4" y="8" rx="2" />
				<path d="M2 14h2" />
				<path d="M20 14h2" />
				<path d="M15 13v2" />
				<path d="M9 13v2" />
			</g>
			<path d={BOLT} transform={bolt} />
		</svg>
	);
});
AgentZap.displayName = "Icon(agent-zap)";

// Added by hand (no lucide equivalent was in use): inspector tab icons.
export const Chat = fromEditorial(editorialIcons.Chat, "chat");
export const CheckWaves = fromMyna(MynaCheckWaves, "check-waves", "full");
export const Package = fromEditorial(editorialIcons.Package, "package");

// Added for screens that landed on main after the port.
export const Building2 = fromMyna(MynaBuilding, "building-2", "full");
export const Mail = fromMyna(MynaMail, "mail", "full");
export const Rows2 = fromMyna(MynaRows, "rows-2");
export const Terminal = fromMyna(MynaTerminal, "terminal", "full");
export const Ungroup = fromLucide(LucideUngroup, "ungroup");
export const Pipette = fromLucide(LucidePipette, "pipette");
export const Shapes = fromLucide(LucideShapes, "shapes");
export const SquareRoundCorner = fromLucide(LucideSquareRoundCorner, "square-round-corner");
export const TextAlignCenter = fromMyna(MynaTextAlignCenter, "text-align-center", "full");
export const TextAlignEnd = fromMyna(MynaTextAlignRight, "text-align-end", "full");
export const TextAlignJustify = fromLucide(LucideTextAlignJustify, "text-align-justify");
export const TextAlignStart = fromMyna(MynaTextAlignLeft, "text-align-start", "full");
export const Type = fromMyna(MynaTypeText, "type", "full");
export const Underline = fromMyna(MynaTypeUnderline, "underline", "full");
export const UserPlus = fromMyna(MynaUserPlus, "user-plus");
export const ZoomIn = fromMyna(MynaSearchPlus, "zoom-in");
export const ZoomOut = fromMyna(MynaSearchMinus, "zoom-out");
export const DecimalsArrowLeft = fromLucide(LucideDecimalsArrowLeft, "decimals-arrow-left");
export const DecimalsArrowRight = fromLucide(LucideDecimalsArrowRight, "decimals-arrow-right");

// The onboarding illustrations' icons.
export const CircleCheckBig = fromMyna(MynaCheckCircle, "circle-check-big");
export const ListFilter = fromMyna(MynaFilter, "list-filter");
export const Menu = fromMyna(MynaMenu, "menu");
export const EllipsisVertical = fromMyna(MynaDotsVertical, "ellipsis-vertical");
export const Cog = fromMyna(MynaCog, "cog");
export const Layers = fromEditorial(editorialIcons.Layers, "layers");
export const SquarePen = fromMyna(MynaEdit, "square-pen");

/**
 * A spinning icon whose spin runs on the compositor. Chromium cannot composite
 * an animation on an SVG element, so `animate-spin` on the icon itself restyles
 * and repaints it on the main thread every frame: about a fifth of a core per
 * spinner on a 120 Hz display, for as long as an agent works. Here a span takes
 * the icon's box and every class (size, margin, colour, `animate-spin`,
 * `motion-reduce:*`) and spins; the icon fills it. `block align-middle` is what
 * Tailwind's preflight gives an <svg>, so the box lays out as the icon did.
 * Use it for spinners that stay up while work runs; the icon must be sized by
 * `className`, not by a parent's `[&_svg]` rule.
 */
export function SpinningIcon({ icon: Icon, className, iconProps, ...rest }: {
	icon: AppIcon;
	className?: string;
	iconProps?: AppIconProps;
} & Omit<HTMLAttributes<HTMLSpanElement>, "children"> & Record<`data-${string}`, string | undefined>) {
	return (
		<span
			role={rest["aria-label"] || rest["aria-labelledby"] ? "img" : undefined}
			{...rest}
			className={cn("block align-middle", className)}
			data-spinning-icon=""
		>
			<Icon aria-hidden="true" {...iconProps} className="size-full" />
		</span>
	);
}
