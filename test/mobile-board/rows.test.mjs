import assert from "node:assert/strict";
import test from "node:test";
import { validateRows } from "./rows.mjs";

const local = { hostId: "lab-local", hostName: "Laptop", projectId: "P0", id: "W0" };
const cloud = { ...local, hostId: "orchestrator-cloud", hostName: "Cloud" };

test("requires a paired machine and permits an optional Cloud with matching row IDs", () => {
	validateRows([local]);
	validateRows([local, cloud]);
	assert.throws(() => validateRows([cloud]), /lab-local/);
});

test("rejects inconsistent labels and duplicate IDs within a host", () => {
	assert.throws(() => validateRows([local, { ...local, id: "W1", hostName: "Desktop" }]), /machine name/);
	assert.throws(() => validateRows([local, local]), /distinct/);
});

test("reserves each orchestrator ID only on its own host", () => {
	const worker = { ...local, projectId: "P1", id: "owner-P0" };
	assert.throws(() => validateRows([local, worker]), /collides/);
	validateRows([cloud, worker]);
});
