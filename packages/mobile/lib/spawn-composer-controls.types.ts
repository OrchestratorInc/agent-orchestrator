import type { ReactNode } from "react";
import type { ComposerImageAsset, PasteOverflow } from "./chat/composerImages";
import type { ChatConfigOption, ChatSkill } from "./chat/types";
import type { FastToggle } from "./effort-slider";
import type { ProjectWords } from "./orchestrator/words";
import type { WheelAccounts } from "./model-wheel-accounts";
import type { EffortChoice } from "./modelEffort";
import type { VoiceState } from "./voice/types";

export type SpawnComposerOption = {
	unavailableReason?: string;
	id: string;
	label: string;
	/**
	 * A project row's glyph: a folder, the standalone agent's new-conversation
	 * mark, or a folder with a plus for creating a project. A machine's: a
	 * computer, or a cloud for Orchestrator Cloud.
	 */
	icon?: "folder" | "orchestrator" | "message-square-plus" | "folder-plus" | "plus" | "cloud";
	sectionBreakBefore?: boolean;
	/** The name where the whole label has no room, such as a control's face. */
	shortLabel?: string;
	/** A second line under the label in its menu, such as Cloud's "1 hour free". */
	detail?: string;
};

/**
 * One agent's models as its menu offers them: the first few (with the picked
 * one kept in), how many there are in all, and the catalog's own default.
 */
export type SpawnAgentModels = {
	/** The newest of each family, as the chat's menu lists them first. */
	models: readonly SpawnComposerOption[];
	/** Older versions, one level down under "Older models", as in chat; may be empty. */
	older?: readonly SpawnComposerOption[];
	total: number;
	/** The model the catalog marks as its default, when it names one. */
	defaultLabel?: string;
	defaultId?: string;
	allowCustom?: boolean;
};

export type SpawnComposerVoice = {
	state: VoiceState;
	/** The live transcript, drawn in the field's place while the mic is open. */
	partial: string;
	/** The input level for the field's waveform (`useVoiceInput`). */
	subscribeLevel: (listener: (level: number) => void) => () => void;
	/** Starts or finishes hands-free dictation: the mic's tap. */
	onToggleLatched: () => void;
};

export type SpawnComposerControlsProps = {
	hosts: readonly SpawnComposerOption[];
	hostId: string | null;
	onSelectHost: (hostId: string) => void;
	projects: readonly SpawnComposerOption[];
	words?: ProjectWords;
	projectId: string | null;
	onSelectProject: (projectId: string) => void;
	agents: readonly SpawnComposerOption[];
	harness: string;
	onSelectHarness: (harness: string) => void;
	/** The picked agent's models. */
	models: readonly SpawnComposerOption[];
	/** Every agent's models, so a menu can offer an agent and its model in one step. */
	agentModels: Readonly<Record<string, SpawnAgentModels>>;
	/** "__auto__" for the default model, or the picked model's id. */
	modelSelection: string;
	modelLabel: string;
	/** Whether the task runs the agent's default model: nothing picked, and the project pins none. */
	usesDefaultModel: boolean;
	/** Opens an agent's whole catalog, for one too long to list in a menu. */
	onBrowseModels: (harness: string) => void;
	onSelectModel: (model: string) => void;
	/** Picks an agent and one of its models together. */
	onSelectAgentModel: (harness: string, model: string) => void;
	/** The approval modes the picked agent can start in, and the one it will. */
	approvalModes: readonly SpawnComposerOption[];
	approvalMode: string;
	onSelectApprovalMode: (mode: string) => void;
	/** The picked model's effort levels, the one it will run at checked; empty for a model that takes none. */
	effortChoices: readonly EffortChoice[];
	onSelectEffort: (effort: string) => void;
	/**
	 * Fast mode, the effort slider's bolt: only where the task can start in it
	 * (a machine's own task on a model with a faster tier), else none. Kept the
	 * same object between renders, as the slider's host is memoised.
	 */
	fast?: FastToggle;
	/**
	 * The settings the agent last reported in a chat on this machine
	 * (chatSettingsTemplate), so the permission picker names its modes as the
	 * chat does; none before it has.
	 */
	settingsTemplate?: readonly ChatConfigOption[];
	/** The picked agent's accounts, for the model picker; absent on Cloud. */
	accounts?: WheelAccounts;
	focused?: boolean;
	/**
	 * Claude Code's Ultracode, the switch at the slider's left: only for a
	 * machine's own Claude Code task, else none. Kept the same object between
	 * renders, as the slider's host is memoised.
	 */
	ultracode?: FastToggle;
	/** The attach button offers both the photo library and the file picker. */
	onChoosePhoto: () => void;
	onChooseFile: () => void;
	/** Takes images pasted into the prompt field; null while they can't be attached. */
	onPasteImages?: ((assets: ComposerImageAsset[], overflow?: PasteOverflow) => void) | null;
	/** Attaching is off: the chosen target can't take files (Cloud on a plan without them, or outside Chat). */
	attachDisabled?: boolean;
	/** Dictation into the prompt: tap to start, tap again to finish. */
	voice: SpawnComposerVoice;
	/** The task's prompt, written in the composer's field. */
	prompt: string;
	onChangePrompt: (value: string) => void;
	/** The picked agent's skills for a `/` at the start of the prompt; absent on Cloud. */
	onLoadSkills?: () => Promise<ChatSkill[]>;
	/** Names who will answer, as a conversation's field does: "Ask Codex". */
	placeholder: string;
	/** The picked files, shown above the composer as the chat shows its own. */
	attachments: ReactNode;
	onSpawn: (prompt: string) => void;
	busy: boolean;
	disabled: boolean;
};
