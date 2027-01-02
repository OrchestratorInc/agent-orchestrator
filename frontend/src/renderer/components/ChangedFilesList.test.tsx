import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CHANGED_FILES_SHOWN, ChangedFilesList } from "./ChangedFilesList";

const file = (path: string, status: "added" | "modified" | "deleted" | "renamed" = "modified", additions = 1, deletions = 0) => ({ path, status, additions, deletions, size: 1, binary: false });

describe("ChangedFilesList", () => {
	it("lists files flat in path order with their full workspace paths", async () => {
		const onOpenFile = vi.fn();
		render(<ChangedFilesList files={[file("src/b.ts", "modified", 2, 1), file("README.md", "added", 4, 0)]} id="l" onOpenAll={() => {}} onOpenFile={onOpenFile} />);
		const rows = screen.getAllByRole("button");
		expect(rows[0]).toHaveAccessibleName(/^README\.md\s*4 lines added\s*, added$/);
		expect(rows[1]).toHaveAccessibleName(/^src\/b\.ts\s*2 lines added, 1 line deleted\s*, modified$/);
		expect(rows[1]).toHaveTextContent("src/b.ts+2−1");
		expect(rows[2]).toHaveAccessibleName("View all changes");
		expect(screen.getByText("src/")).toHaveClass("min-w-0", "shrink-[100]", "truncate");
		expect(screen.getByText("b.ts")).toHaveClass("flex-auto", "truncate");
		await userEvent.click(screen.getByRole("button", { name: /b\.ts/ }));
		expect(onOpenFile).toHaveBeenCalledWith("src/b.ts");
	});

	it("keeps duplicate filenames distinct across repositories, including created and renamed files", () => {
		const files = [
			file("alpha/workspace-test.txt", "modified"),
			file("beta/workspace-test.txt", "added"),
			{ ...file("alpha/new-name.txt", "renamed"), previousPath: "alpha/old-name.txt" },
		];
		render(<ChangedFilesList files={files} id="l" onOpenAll={() => {}} />);
		for (const path of ["alpha/workspace-test.txt", "beta/workspace-test.txt", "alpha/new-name.txt"]) {
			expect(screen.getAllByRole("listitem").some((row) => row.textContent?.includes(path))).toBe(true);
		}
		expect(screen.getAllByText("alpha/")[0]).toHaveClass("min-w-0", "shrink-[100]", "truncate");
		expect(screen.getByText("beta/")).toHaveClass("min-w-0", "shrink-[100]", "truncate");
		expect(screen.getByRole("button", { name: /alpha\/new-name\.txt/ })).toHaveAttribute("title", "alpha/old-name.txt → alpha/new-name.txt");
	});

	it("leaves out a count with nothing on it", () => {
		render(<ChangedFilesList files={[file("a.ts", "modified", 0, 3), file("b.png", "added", 0, 0)]} id="l" onOpenAll={() => {}} />);
		expect(screen.getByRole("button", { name: /^a\.ts\s*3 lines deleted\s*, modified$/ })).toHaveTextContent(/^a\.ts−3/);
		expect(screen.getByRole("button", { name: /b\.png/ })).not.toHaveTextContent(/[+−]/);
	});

	it("shows the first few and leaves the rest to the full view", async () => {
		const files = Array.from({ length: CHANGED_FILES_SHOWN + 3 }, (_, index) => file(`f${String(index).padStart(2, "0")}.ts`, "deleted"));
		const onOpenAll = vi.fn();
		render(<ChangedFilesList files={files} id="l" onOpenAll={onOpenAll} />);
		expect(screen.getAllByRole("button", { name: /\.ts.*, deleted/ })).toHaveLength(CHANGED_FILES_SHOWN);
		await userEvent.click(screen.getByRole("button", { name: "View all changes (+3 more files)" }));
		expect(onOpenAll).toHaveBeenCalled();
	});

	it("lets a long first folder truncate before the basename while preserving counts", () => {
		const firstFolder = `${"long-folder-segment-".repeat(5)}/`;
		const path = `${firstFolder}dir/index.ts`;
		render(<ChangedFilesList files={[file(path, "modified", 12, 3)]} id="l" onOpenAll={() => {}} />);
		const row = screen.getByRole("button", { name: /index\.ts/ });
		expect(row).toHaveAttribute("title", path);
		const prefix = screen.getByText(firstFolder);
		expect(prefix).toHaveClass("min-w-0", "shrink-[100]", "truncate");
		expect(screen.getByText("dir/")).toHaveClass("min-w-0", "shrink-[1000]", "truncate");
		expect(screen.getByText("index.ts")).toHaveClass("min-w-0", "flex-auto", "truncate");
		expect(prefix.parentElement).toHaveClass("min-w-0", "flex-1", "overflow-hidden");
		expect(row).toHaveTextContent("+12−3");
	});
});
