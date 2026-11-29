// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DirtyFileCloseDialog } from "./DirtyFileCloseDialog";

describe("DirtyFileCloseDialog", () => {
	it("shows the save failure's reason and details without discarding", async () => {
		const onDiscard = vi.fn();
		const onSave = vi.fn().mockResolvedValue({ summary: "The file changed. Reload before saving.", detail: "WORKSPACE_FILE_STALE\nrequest: req-1", retryable: false });
		render(<DirtyFileCloseDialog path="file.ts" onCancel={vi.fn()} onDiscard={onDiscard} onSave={onSave} />);
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("The file changed. Reload before saving.");
		expect(screen.getByText(/WORKSPACE_FILE_STALE/)).not.toBeVisible();
		await userEvent.click(screen.getByText("Details"));
		expect(screen.getByText(/WORKSPACE_FILE_STALE/)).toBeVisible();
		expect(onDiscard).not.toHaveBeenCalled();
	});

	it.each(["Discard", "Cancel", "Escape"])("handles %s without saving", async (action) => {
		const onCancel = vi.fn();
		const onDiscard = vi.fn();
		const onSave = vi.fn();
		render(<DirtyFileCloseDialog path="file.ts" onCancel={onCancel} onDiscard={onDiscard} onSave={onSave} />);
		if (action === "Escape") fireEvent.keyDown(document, { key: "Escape" });
		else await userEvent.click(screen.getByRole("button", { name: action }));
		await waitFor(() => expect(action === "Discard" ? onDiscard : onCancel).toHaveBeenCalledOnce());
		expect(onSave).not.toHaveBeenCalled();
		expect(action === "Discard" ? onCancel : onDiscard).not.toHaveBeenCalled();
	});
});
