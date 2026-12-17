import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { settingsMock, updateMock, errorState } = vi.hoisted(() => ({
	settingsMock: vi.fn(),
	updateMock: vi.fn(),
	errorState: { current: undefined as string | undefined },
}));

vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settingsMock(), isLoading: false, error: null }),
}));
vi.mock("../../hooks/useBotsExperience", () => ({
	useUpdateBotsExperience: () => ({ update: updateMock, saving: false, error: errorState.current }),
}));

import { BotsExperienceRow } from "./BotsExperienceRow";

const name = "Bots Experience";

describe("Bots Experience switch", () => {
	beforeEach(() => {
		updateMock.mockReset();
		errorState.current = undefined;
	});

	it("is off and disabled by default so new users cannot turn bots on", async () => {
		settingsMock.mockReturnValue({});
		render(<BotsExperienceRow />);
		const toggle = screen.getByRole("switch", { name });
		expect(toggle).not.toBeChecked();
		expect(toggle).toBeDisabled();
		await userEvent.click(toggle);
		expect(updateMock).not.toHaveBeenCalled();
	});

	it("confirms before turning bots off because it cannot be re-enabled", async () => {
		settingsMock.mockReturnValue({ botsExperience: true });
		render(<BotsExperienceRow />);
		const toggle = screen.getByRole("switch", { name });
		expect(toggle).toBeChecked();
		await userEvent.click(toggle);
		expect(updateMock).not.toHaveBeenCalled();
		expect(screen.getByRole("dialog")).toHaveTextContent("Turn off Bots Experience?");
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(updateMock).not.toHaveBeenCalled();

		await userEvent.click(toggle);
		await userEvent.click(screen.getByRole("button", { name: "Turn off" }));
		expect(updateMock).toHaveBeenCalledWith(false);
	});

	it("is disabled until settings load", () => {
		settingsMock.mockReturnValue(undefined);
		render(<BotsExperienceRow />);
		expect(screen.getByRole("switch", { name })).toBeDisabled();
	});

	it("says when a save failed", () => {
		settingsMock.mockReturnValue({});
		errorState.current = "boom";
		render(<BotsExperienceRow />);
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save. Try again.");
	});
});
