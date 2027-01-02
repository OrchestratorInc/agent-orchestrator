import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Platform } from "react-native";
import { backOr } from "../../lib/backNavigation";
import { readChatSheet, releaseChatSheet, type AccountPickerEntry, type AccountPickerState } from "../../lib/chat/chatSheetRegistry";
import { useSheetEntryPresent } from "../../lib/chat/useSheetEntryPresent";
import { userFacingError } from "../../lib/connectionError";
import { usePickerCatalog } from "../../lib/usePickerCatalog";
import { haptics } from "../../lib/haptics";
import { NativePickerList } from "../../lib/NativePickerList";
import { SheetHeader } from "../../lib/ui";

export default function AccountSheetRoute() {
	const { sheetKey } = useLocalSearchParams<{ sheetKey?: string }>();
	const entry = readChatSheet(sheetKey);
	const picker = entry?.kind === "account-picker" ? entry : undefined;
	useEffect(() => () => releaseChatSheet(sheetKey), [sheetKey]);
	useSheetEntryPresent(Boolean(picker));
	return picker && sheetKey ? <AccountPicker key={sheetKey} entry={picker} sheetKey={sheetKey} /> : null;
}

function AccountPicker({ entry, sheetKey }: { entry: AccountPickerEntry; sheetKey: string }) {
	const router = useRouter();
	const [state, setState] = useState<AccountPickerState>(entry);
	useEffect(() => entry.subscribe?.(setState), [entry]);
	const read = useCallback((refresh: boolean) => refresh ? entry.reload?.() : undefined, [entry]);
	const { refreshing, onRefresh, error } = usePickerCatalog(sheetKey, read, userFacingError);
	const { options, selected } = state;
	return (
		<NativePickerList
			header={<SheetHeader title={Platform.OS === "ios" ? undefined : "Account"} subtitle={error ?? entry.subtitle} />}
			options={options}
			selected={selected}
			onSelect={(id) => {
				if (!options.some((row) => row.id === id && !row.disabled)) return;
				haptics.select();
				backOr(router);
				if (id !== selected) entry.onSelect(id);
			}}
			refreshing={refreshing}
			onRefresh={onRefresh}
			empty="No accounts on this machine."
		/>
	);
}

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";
