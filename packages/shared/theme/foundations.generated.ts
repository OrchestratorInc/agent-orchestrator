export const MOTION_MS = {"quick":80,"fast":120,"normal":150,"moderate":200,"slow":250,"panel":280,"shell":200} as const;
export const EASE_OUT = [0.23,1,0.32,1] as const;
export const EASE_IN_OUT = [0.77,0,0.175,1] as const;
export const EASE_DRAWER = [0.32,0.72,0,1] as const;
export const RADIUS_PX = {"xs":4,"sm":6,"md":8,"lg":10,"control":8,"panel":14,"chat-bubble":14,"full":999,"swatch":2,"window":18,"center-panel":12,"chat-composer":20,"command-item":6,"settings-row":16,"settings-action":16,"settings-dialog-lg":24,"topbar-control":7} as const;
export const TRACKING_EM = {"tight-xl":-0.025,"tight-lg":-0.015,"tight":-0.01,"wide-xs":0.04,"wide-sm":0.05,"wide":0.06,"wide-md":0.08,"wide-lg":0.09,"wide-xl":0.12} as const;
export const foundations = {
	"dark": {
		"background": {
			"value": "oklch(0.222 0.002 75)",
			"hex": "#1c1b1a",
			"description": "Canvas"
		},
		"foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Primary content"
		},
		"card": {
			"value": "oklch(0.260 0.002 75)",
			"hex": "#252423",
			"description": "Raised cards and grouped content"
		},
		"card-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Text on cards"
		},
		"popover": {
			"value": "oklch(0.308 0.002 75)",
			"hex": "#30302f",
			"description": "Popovers and modal elevation"
		},
		"popover-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Text on popovers"
		},
		"primary": {
			"value": "oklch(0.905 0.002 85)",
			"hex": "#e0dfde",
			"description": "Primary action fill"
		},
		"primary-foreground": {
			"value": "oklch(0.222 0.002 75)",
			"hex": "#1c1b1a",
			"description": "Text on primary actions"
		},
		"secondary": {
			"value": "oklch(0.303 0.002 75)",
			"hex": "#2f2e2d",
			"description": "Secondary controls"
		},
		"secondary-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Text on secondary controls"
		},
		"muted": {
			"value": "oklch(0.303 0.002 75)",
			"hex": "#2f2e2d",
			"description": "Muted sub-surfaces"
		},
		"muted-foreground": {
			"value": "oklch(0.730 0.003 80)",
			"hex": "#a9a7a6",
			"description": "Secondary explanations and idle state"
		},
		"accent": {
			"value": "oklch(0.303 0.002 75)",
			"hex": "#2f2e2d",
			"description": "Selected or hovered sub-surfaces"
		},
		"accent-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Text on selected sub-surfaces"
		},
		"destructive": {
			"value": "#fb4934",
			"hex": "#fb4934",
			"description": "Destructive actions and failures"
		},
		"border": {
			"value": "oklch(1 0 0 / 7%)",
			"hex": "#ffffff12",
			"description": "Translucent hairline between regions"
		},
		"input": {
			"value": "oklch(1 0 0 / 4%)",
			"hex": "#ffffff0a",
			"description": "Input well and strong border alias"
		},
		"ring": {
			"value": "oklch(0.620 0.002 75)",
			"hex": "#878685",
			"description": "Focus ring"
		},
		"chart-1": {
			"value": "oklch(0.84 0 0)",
			"hex": "#cacaca",
			"description": "Chart tone 1"
		},
		"chart-2": {
			"value": "oklch(0.6 0 0)",
			"hex": "#808080",
			"description": "Chart tone 2"
		},
		"chart-3": {
			"value": "oklch(0.48 0 0)",
			"hex": "#5d5d5d",
			"description": "Chart tone 3 and dark terminated state"
		},
		"chart-4": {
			"value": "oklch(0.4 0 0)",
			"hex": "#484848",
			"description": "Chart tone 4 and unknown state"
		},
		"chart-5": {
			"value": "oklch(0.29 0 0)",
			"hex": "#2b2b2b",
			"description": "Chart tone 5"
		},
		"sidebar": {
			"value": "oklch(0.192 0.002 75)",
			"hex": "#151413",
			"description": "Sidebar rail"
		},
		"sidebar-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Sidebar text"
		},
		"sidebar-primary": {
			"value": "oklch(0.905 0.002 85)",
			"hex": "#e0dfde",
			"description": "Primary sidebar action"
		},
		"sidebar-primary-foreground": {
			"value": "oklch(0.222 0.002 75)",
			"hex": "#1c1b1a",
			"description": "Text on primary sidebar actions"
		},
		"sidebar-accent": {
			"value": "oklch(0.303 0.002 75)",
			"hex": "#2f2e2d",
			"description": "Selected sidebar row"
		},
		"sidebar-accent-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Text on selected sidebar rows"
		},
		"sidebar-border": {
			"value": "var(--border)",
			"hex": "#ffffff12",
			"description": "Sidebar divider"
		},
		"sidebar-ring": {
			"value": "oklch(0.62 0 0)",
			"hex": "#868686",
			"description": "Sidebar focus ring"
		},
		"color-text-passive": {
			"value": "oklch(0.62 0.003 80)",
			"hex": "#878684",
			"description": "Passive metadata and quiet chrome"
		},
		"color-brand-logo": {
			"value": "#338ad3",
			"hex": "#338ad3",
			"description": "Brand mark and solid fills. Use the text shade for small labels and links"
		},
		"color-brand-logo-bright": {
			"value": "#66a4de",
			"hex": "#66a4de",
			"description": "High-contrast brand detail"
		},
		"color-brand-logo-foreground": {
			"value": "#ffffff",
			"hex": "#ffffff",
			"description": "Text over the solid brand fill"
		},
		"color-brand-logo-text": {
			"value": "#66a4de",
			"hex": "#66a4de",
			"description": "Links, inline code and small brand labels. Lighten on dark and deepen on light"
		},
		"color-status-working": {
			"value": "#60a5fa",
			"hex": "#60a5fa",
			"description": "Active spinner, live activity, progress that is currently observed"
		},
		"color-status-needs-you": {
			"value": "#f06445",
			"hex": "#f06445",
			"description": "Blocked, question, actionable interruption"
		},
		"color-status-validating": {
			"value": "#e58bb5",
			"hex": "#e58bb5",
			"description": "AO is turning the PR: checks, review pass, or fixing feedback"
		},
		"color-status-in-review": {
			"value": "#f59e0b",
			"hex": "#f59e0b",
			"description": "Review pending, changes requested"
		},
		"color-status-ready": {
			"value": "#4ade80",
			"hex": "#4ade80",
			"description": "Mergeable, approved, completed actionable success"
		},
		"color-status-merged": {
			"value": "#c084fc",
			"hex": "#c084fc",
			"description": "Historical terminal completion state"
		},
		"color-status-idle": {
			"value": "var(--muted-foreground)",
			"hex": "#a9a7a6",
			"description": "Idle or unknown. Neutral, not a hidden failure"
		},
		"color-status-exited": {
			"value": "var(--destructive)",
			"hex": "#fb4934",
			"description": "Failed CI, destructive or failed operation"
		},
		"color-status-unknown": {
			"value": "var(--chart-4)",
			"hex": "#484848",
			"description": "Legacy unknown state. Use muted or passive for neutral idle indicators"
		}
	},
	"light": {
		"background": {
			"value": "oklch(0.985 0.002 85)",
			"hex": "#fbfaf9",
			"description": "Canvas"
		},
		"foreground": {
			"value": "oklch(0.180 0.002 70)",
			"hex": "#121111",
			"description": "Primary content"
		},
		"card": {
			"value": "oklch(1.000 0.000 0)",
			"hex": "#ffffff",
			"description": "Raised cards and grouped content"
		},
		"card-foreground": {
			"value": "oklch(0.180 0.002 70)",
			"hex": "#121111",
			"description": "Text on cards"
		},
		"popover": {
			"value": "oklch(1.000 0.000 0)",
			"hex": "#ffffff",
			"description": "Popovers and modal elevation"
		},
		"popover-foreground": {
			"value": "oklch(0.180 0.002 70)",
			"hex": "#121111",
			"description": "Text on popovers"
		},
		"primary": {
			"value": "oklch(0.240 0.002 70)",
			"hex": "#201f1e",
			"description": "Primary action fill"
		},
		"primary-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Text on primary actions"
		},
		"secondary": {
			"value": "oklch(0.955 0.002 80)",
			"hex": "#f1f0ef",
			"description": "Secondary controls"
		},
		"secondary-foreground": {
			"value": "oklch(0.180 0.002 70)",
			"hex": "#121111",
			"description": "Text on secondary controls"
		},
		"muted": {
			"value": "oklch(0.955 0.002 80)",
			"hex": "#f1f0ef",
			"description": "Muted sub-surfaces"
		},
		"muted-foreground": {
			"value": "oklch(0.480 0.003 70)",
			"hex": "#5f5d5c",
			"description": "Secondary explanations and idle state"
		},
		"accent": {
			"value": "oklch(0.945 0.002 80)",
			"hex": "#ededeb",
			"description": "Selected or hovered sub-surfaces"
		},
		"accent-foreground": {
			"value": "oklch(0.180 0.002 70)",
			"hex": "#121111",
			"description": "Text on selected sub-surfaces"
		},
		"destructive": {
			"value": "#9d0006",
			"hex": "#9d0006",
			"description": "Destructive actions and failures"
		},
		"border": {
			"value": "oklch(0 0 0 / 8%)",
			"hex": "#00000014",
			"description": "Translucent hairline between regions"
		},
		"input": {
			"value": "oklch(0 0 0 / 4%)",
			"hex": "#0000000a",
			"description": "Input well and strong border alias"
		},
		"ring": {
			"value": "oklch(0.64 0 0)",
			"hex": "#8c8c8c",
			"description": "Focus ring"
		},
		"chart-1": {
			"value": "oklch(0.72 0 0)",
			"hex": "#a4a4a4",
			"description": "Chart tone 1"
		},
		"chart-2": {
			"value": "oklch(0.52 0 0)",
			"hex": "#696969",
			"description": "Chart tone 2"
		},
		"chart-3": {
			"value": "oklch(0.4 0 0)",
			"hex": "#484848",
			"description": "Chart tone 3 and dark terminated state"
		},
		"chart-4": {
			"value": "oklch(0.32 0 0)",
			"hex": "#333333",
			"description": "Chart tone 4 and unknown state"
		},
		"chart-5": {
			"value": "oklch(0.24 0 0)",
			"hex": "#1f1f1f",
			"description": "Chart tone 5"
		},
		"sidebar": {
			"value": "oklch(0.968 0.002 80)",
			"hex": "#f5f4f3",
			"description": "Sidebar rail"
		},
		"sidebar-foreground": {
			"value": "oklch(0.180 0.002 70)",
			"hex": "#121111",
			"description": "Sidebar text"
		},
		"sidebar-primary": {
			"value": "oklch(0.240 0.002 70)",
			"hex": "#201f1e",
			"description": "Primary sidebar action"
		},
		"sidebar-primary-foreground": {
			"value": "oklch(0.970 0.002 85)",
			"hex": "#f6f5f4",
			"description": "Text on primary sidebar actions"
		},
		"sidebar-accent": {
			"value": "oklch(0.940 0.002 80)",
			"hex": "#ecebea",
			"description": "Selected sidebar row"
		},
		"sidebar-accent-foreground": {
			"value": "oklch(0.180 0.002 70)",
			"hex": "#121111",
			"description": "Text on selected sidebar rows"
		},
		"sidebar-border": {
			"value": "var(--border)",
			"hex": "#00000014",
			"description": "Sidebar divider"
		},
		"sidebar-ring": {
			"value": "oklch(0.64 0 0)",
			"hex": "#8c8c8c",
			"description": "Sidebar focus ring"
		},
		"color-text-passive": {
			"value": "oklch(0.55 0.003 70)",
			"hex": "#737170",
			"description": "Passive metadata and quiet chrome"
		},
		"color-brand-logo": {
			"value": "#338ad3",
			"hex": "#338ad3",
			"description": "Brand mark and solid fills. Use the text shade for small labels and links"
		},
		"color-brand-logo-bright": {
			"value": "#2f6da4",
			"hex": "#2f6da4",
			"description": "High-contrast brand detail"
		},
		"color-brand-logo-foreground": {
			"value": "#ffffff",
			"hex": "#ffffff",
			"description": "Text over the solid brand fill"
		},
		"color-brand-logo-text": {
			"value": "#2f6da4",
			"hex": "#2f6da4",
			"description": "Links, inline code and small brand labels. Lighten on dark and deepen on light"
		},
		"color-status-working": {
			"value": "#2563eb",
			"hex": "#2563eb",
			"description": "Active spinner, live activity, progress that is currently observed"
		},
		"color-status-needs-you": {
			"value": "#c2412d",
			"hex": "#c2412d",
			"description": "Blocked, question, actionable interruption"
		},
		"color-status-validating": {
			"value": "#9b4871",
			"hex": "#9b4871",
			"description": "AO is turning the PR: checks, review pass, or fixing feedback"
		},
		"color-status-in-review": {
			"value": "#d97706",
			"hex": "#d97706",
			"description": "Review pending, changes requested"
		},
		"color-status-ready": {
			"value": "#16a34a",
			"hex": "#16a34a",
			"description": "Mergeable, approved, completed actionable success"
		},
		"color-status-merged": {
			"value": "#892fdb",
			"hex": "#892fdb",
			"description": "Historical terminal completion state"
		},
		"color-status-idle": {
			"value": "var(--muted-foreground)",
			"hex": "#5f5d5c",
			"description": "Idle or unknown. Neutral, not a hidden failure"
		},
		"color-status-exited": {
			"value": "var(--destructive)",
			"hex": "#9d0006",
			"description": "Failed CI, destructive or failed operation"
		},
		"color-status-unknown": {
			"value": "var(--chart-4)",
			"hex": "#333333",
			"description": "Legacy unknown state. Use muted or passive for neutral idle indicators"
		}
	},
	"base": {
		"font-family-base": {
			"value": "\"Geist Variable\", \"Geist\", ui-sans-serif, system-ui, sans-serif",
			"description": "Bundled Geist for interface and body text"
		},
		"font-family-document": {
			"value": "\"Geist Variable\", \"Geist\", ui-sans-serif, system-ui, sans-serif",
			"description": "Geist for More Artifacts document text on every platform, including macOS"
		},
		"font-family-mono": {
			"value": "\"Geist Mono Variable\", \"Geist Mono\", \"JetBrainsMono Nerd Font Mono\", \"JetBrainsMono Nerd Font\",\n\t\t\"FiraCode Nerd Font Mono\", \"FiraCode Nerd Font\", \"MesloLGS NF\", ui-monospace, SFMono-Regular, Menlo, Monaco,\n\t\tConsolas, \"Liberation Mono\", \"Courier New\", monospace",
			"description": "Bundled Geist Mono for code and terminal with Nerd Font fallbacks"
		},
		"font-size-caption": {
			"value": "11px",
			"description": "the smallest label: badges, counts, timestamps, shortcuts"
		},
		"font-size-sm": {
			"value": "12px",
			"description": "secondary chrome and metadata / Tailwind text-xs"
		},
		"font-size-base": {
			"value": "13px",
			"description": "controls: buttons, rows, tabs, menus"
		},
		"font-size-md": {
			"value": "14px",
			"description": "body and chat prose / Tailwind text-sm"
		},
		"font-size-subtitle": {
			"value": "16px",
			"description": "dialog and section titles"
		},
		"font-size-brand": {
			"value": "16px",
			"description": "titlebar / board project name"
		},
		"font-size-heading-sm": {
			"value": "18px",
			"description": "empty-state headings"
		},
		"font-size-dialog-title": {
			"value": "18px",
			"description": "import and first-run dialog titles"
		},
		"font-size-heading": {
			"value": "22px",
			"description": "route-level title"
		},
		"font-size-heading-lg": {
			"value": "22px",
			"description": "preview mock headings"
		},
		"font-size-nano": {
			"value": "8px",
			"description": "initials in a 16px avatar"
		},
		"font-size-glyph-xs": {
			"value": "7px",
			"description": "count badges on 12px icons"
		},
		"font-size-glyph": {
			"value": "9px",
			"description": "initials in 20px avatars and tiles"
		},
		"font-size-command-input": {
			"value": "16px",
			"description": "Command input"
		},
		"font-size-settings-title": {
			"value": "28px",
			"description": "Settings page title"
		},
		"font-size-import-title": {
			"value": "20px",
			"description": "Import title"
		},
		"font-size-reading": {
			"value": "16px",
			"description": "Markdown document body"
		},
		"font-size-composer-input": {
			"value": "16px",
			"description": "Chat composer textarea"
		},
		"font-weight-medium": {
			"value": "500",
			"description": "Controls and small hierarchy"
		},
		"font-weight-semibold": {
			"value": "600",
			"description": "Headings, selection and primary emphasis"
		},
		"line-height-normal": {
			"value": "1.5",
			"description": "Default text"
		},
		"line-height-snug": {
			"value": "1.42",
			"description": "Compact text"
		},
		"line-height-row": {
			"value": "1.25rem",
			"description": "20px — helper rows at text-xs / text-control"
		},
		"line-height-body-md": {
			"value": "1.55",
			"description": "Body prose"
		},
		"line-height-relaxed": {
			"value": "1.6",
			"description": "Relaxed reading"
		},
		"line-height-loose": {
			"value": "1.7",
			"description": "Loose reading"
		},
		"tracking-tight-xl": {
			"value": "-0.025em",
			"description": "Letter spacing for headings"
		},
		"tracking-tight-lg": {
			"value": "-0.015em",
			"description": "Letter spacing for headings"
		},
		"tracking-tight": {
			"value": "-0.01em",
			"description": "Letter spacing for headings"
		},
		"tracking-wide-xs": {
			"value": "0.04em",
			"description": "Letter spacing for metadata"
		},
		"tracking-wide-sm": {
			"value": "0.05em",
			"description": "Letter spacing for metadata"
		},
		"tracking-wide": {
			"value": "0.06em",
			"description": "Letter spacing for metadata"
		},
		"tracking-wide-md": {
			"value": "0.08em",
			"description": "Letter spacing for metadata"
		},
		"tracking-wide-lg": {
			"value": "0.09em",
			"description": "Letter spacing for metadata"
		},
		"tracking-wide-xl": {
			"value": "0.12em",
			"description": "Letter spacing for metadata"
		},
		"duration-quick": {
			"value": "80ms",
			"description": "exits, overlay fades"
		},
		"duration-fast": {
			"value": "120ms",
			"description": "hover, colour, icon, small opacity"
		},
		"duration-normal": {
			"value": "150ms",
			"description": "small state changes, menus opening"
		},
		"duration-moderate": {
			"value": "200ms",
			"description": "entries: toasts, rows, accordions"
		},
		"duration-slow": {
			"value": "250ms",
			"description": "larger entries and fades, docks"
		},
		"duration-panel": {
			"value": "280ms",
			"description": "sidebar and shell layout settling"
		},
		"duration-shell": {
			"value": "200ms",
			"description": "Interface v2 sidebars' spring (SHELL_SPRING) and the chrome following it"
		},
		"space-0_5": {
			"value": "2px",
			"description": "Spacing, 0.5 × base unit"
		},
		"space-0_75": {
			"value": "3px",
			"description": "Spacing, 0.75 × base unit"
		},
		"space-1": {
			"value": "4px",
			"description": "Spacing, 1 × base unit"
		},
		"space-1_25": {
			"value": "5px",
			"description": "Spacing, 1.25 × base unit"
		},
		"space-1_5": {
			"value": "6px",
			"description": "Spacing, 1.5 × base unit"
		},
		"space-1_75": {
			"value": "7px",
			"description": "Spacing, 1.75 × base unit"
		},
		"space-2": {
			"value": "8px",
			"description": "Spacing, 2 × base unit"
		},
		"space-2_25": {
			"value": "9px",
			"description": "Spacing, 2.25 × base unit"
		},
		"space-2_5": {
			"value": "10px",
			"description": "Spacing, 2.5 × base unit"
		},
		"space-2_75": {
			"value": "11px",
			"description": "Spacing, 2.75 × base unit"
		},
		"space-3": {
			"value": "12px",
			"description": "Spacing, 3 × base unit"
		},
		"space-3_25": {
			"value": "13px",
			"description": "Spacing, 3.25 × base unit"
		},
		"space-3_5": {
			"value": "14px",
			"description": "Spacing, 3.5 × base unit"
		},
		"space-3_75": {
			"value": "15px",
			"description": "Spacing, 3.75 × base unit"
		},
		"space-4": {
			"value": "16px",
			"description": "Spacing, 4 × base unit"
		},
		"space-4_5": {
			"value": "18px",
			"description": "Spacing, 4.5 × base unit"
		},
		"space-5": {
			"value": "20px",
			"description": "Spacing, 5 × base unit"
		},
		"space-5_5": {
			"value": "22px",
			"description": "Spacing, 5.5 × base unit"
		},
		"space-6": {
			"value": "24px",
			"description": "Spacing, 6 × base unit"
		},
		"space-8": {
			"value": "32px",
			"description": "Spacing, 8 × base unit"
		},
		"space-10": {
			"value": "40px",
			"description": "Spacing, 10 × base unit"
		},
		"radius": {
			"value": "0.625rem",
			"description": "Base corner"
		},
		"radius-xs": {
			"value": "calc(var(--radius) * 0.4)",
			"description": "Tiny marks"
		},
		"radius-sm": {
			"value": "calc(var(--radius) * 0.6)",
			"description": "Small chips"
		},
		"radius-md": {
			"value": "calc(var(--radius) * 0.8)",
			"description": "Nested controls"
		},
		"radius-lg": {
			"value": "var(--radius)",
			"description": "Large routine corners"
		},
		"radius-control": {
			"value": "var(--radius-md)",
			"description": "Buttons, inputs and triggers"
		},
		"radius-panel": {
			"value": "calc(var(--radius) * 1.4)",
			"description": "Framed surfaces"
		},
		"radius-chat-bubble": {
			"value": "calc(var(--radius-md) + 6px)",
			"description": "Message bubbles and question cards"
		},
		"radius-full": {
			"value": "999px",
			"description": "pills, avatars, status dots"
		},
		"radius-swatch": {
			"value": "2px",
			"description": "board lane squares: square-reading, not a dot"
		},
		"size-center-panel-inset-mac": {
			"value": "6px",
			"description": "Window inset"
		},
		"radius-window": {
			"value": "18px",
			"description": "Outer window"
		},
		"radius-center-panel": {
			"value": "calc(var(--radius-window) - var(--size-center-panel-inset-mac))",
			"description": "Window corner less inset"
		},
		"radius-chat-composer": {
			"value": "20px",
			"description": "Chat composer"
		},
		"radius-command-item": {
			"value": "6px",
			"description": "Command palette rows"
		},
		"radius-settings-row": {
			"value": "16px",
			"description": "Settings rows"
		},
		"radius-settings-action": {
			"value": "16px",
			"description": "Settings actions"
		},
		"radius-settings-dialog-lg": {
			"value": "24px",
			"description": "Large settings dialogs before the Interface v2 override"
		},
		"radius-topbar-control": {
			"value": "7px",
			"description": "Top bar controls"
		},
		"size-icon-xs": {
			"value": "12px",
			"description": "dense metadata, chevrons and marks beside 11-12px text"
		},
		"size-icon-sm": {
			"value": "14px",
			"description": "the default: rows, menus, tabs, anything beside 12-13px text"
		},
		"size-icon-md": {
			"value": "16px",
			"description": "icon buttons, toolbars and the top bar"
		},
		"size-icon-lg": {
			"value": "18px",
			"description": "the icon of a large button or a section heading"
		},
		"size-icon-glyph": {
			"value": "10px",
			"description": "a mark inside a control or badge: the stop square, a warning mark on an avatar"
		},
		"size-icon-display": {
			"value": "24px",
			"description": "the one icon that heads an empty state or a choice tile"
		}
	},
	"mac": {
		"font-family-base": {
			"value": "-apple-system, BlinkMacSystemFont, system-ui, sans-serif",
			"description": "macOS system face, SF Pro"
		},
		"font-family-mono": {
			"value": "\"SF Mono\", SFMono-Regular, ui-monospace, \"JetBrainsMono Nerd Font Mono\", \"JetBrainsMono Nerd Font\",\n\t\t\"FiraCode Nerd Font Mono\", \"FiraCode Nerd Font\", \"MesloLGS NF\", Menlo, monospace",
			"description": "macOS system face, SF Mono with Nerd Font fallbacks"
		}
	},
	"interfaceV2": {
		"radius-chat-composer": {
			"value": "18px",
			"description": "Chat composer"
		},
		"radius-control": {
			"value": "var(--radius-center-panel)",
			"description": "Buttons, inputs and triggers"
		},
		"radius-topbar-control": {
			"value": "var(--radius-center-panel)",
			"description": "Top bar controls"
		},
		"radius-overlay-row": {
			"value": "var(--radius-control)",
			"description": "Menu rows"
		},
		"radius-overlay": {
			"value": "calc(var(--radius-overlay-row) + 5px)",
			"description": "Menu and select panels including edge and padding"
		},
		"radius-dialog": {
			"value": "14px",
			"description": "Dialog frame"
		},
		"radius-control-nested": {
			"value": "var(--radius-md)",
			"description": "Controls close to a dialog edge"
		}
	},
	"macV2": {
		"size-center-panel-inset-mac": {
			"value": "8px",
			"description": "Window inset"
		}
	},
	"tailwind": {
		"spacing": {
			"value": "0.25rem",
			"description": "Tailwind spacing unit for gaps and padding"
		},
		"text-xs--line-height": {
			"value": "calc(1 / 0.75)",
			"description": "Tailwind text xs line height"
		},
		"text-sm--line-height": {
			"value": "calc(1.25 / 0.875)",
			"description": "Tailwind text sm line height"
		},
		"text-2xl": {
			"value": "1.5rem",
			"description": "Display greeting"
		},
		"text-2xl--line-height": {
			"value": "calc(2 / 1.5)",
			"description": "Tailwind text 2xl line height"
		},
		"text-3xl": {
			"value": "1.875rem",
			"description": "Headline number"
		},
		"text-3xl--line-height": {
			"value": "calc(2.25 / 1.875)",
			"description": "Tailwind text 3xl line height"
		},
		"font-weight-normal": {
			"value": "400",
			"description": "Regular text"
		},
		"font-weight-bold": {
			"value": "700",
			"description": "Bold text"
		}
	},
	"easing": {
		"ease-out": {
			"value": "cubic-bezier(0.23, 1, 0.32, 1)",
			"description": "Entry and exit"
		},
		"ease-in-out": {
			"value": "cubic-bezier(0.77, 0, 0.175, 1)",
			"description": "On-screen movement and morphs"
		},
		"ease-drawer": {
			"value": "cubic-bezier(0.32, 0.72, 0, 1)",
			"description": "Sidebar and drawer settle"
		}
	}
} as const;
