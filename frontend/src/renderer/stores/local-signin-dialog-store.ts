import { create } from "zustand";

// Shared open-state for the dev-only local (email/password) cloud sign-in
// dialog. Both sidebar entry points (the expanded row and the collapsed rail
// button) drive the single mounted dialog through this store.
type LocalSignInDialogState = {
	open: boolean;
	/** Called when the person closes the dialog without signing in. */
	onCancel?: () => void;
	openDialog: (onCancel?: () => void) => void;
	closeDialog: () => void;
	setOpen: (open: boolean) => void;
};

export const useLocalSignInDialogStore = create<LocalSignInDialogState>((set, get) => ({
	open: false,
	openDialog: (onCancel) => set({ open: true, onCancel }),
	closeDialog: () => set({ open: false, onCancel: undefined }),
	setOpen: (open) => {
		const { onCancel } = get();
		set({ open, onCancel: undefined });
		if (!open) onCancel?.();
	},
}));
