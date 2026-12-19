export type ChatAttachmentMenuProps = {
	disabled: boolean;
	canAttachFile: boolean;
	onTakePhoto(): void;
	onChoosePhoto(): void;
	onChooseFile(): void;
};
