export type ScriptApproval = {
	id: string;
	path: string;
	postCreate?: string[];
	preRemove?: string[];
	symlinks?: string[];
	env?: Record<string, string>;
};
