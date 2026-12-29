export function validateRows(rows) {
	if (!Array.isArray(rows) || !rows.length || rows.length > 3000 ||
		rows.some(row => !row || !["lab-local", "orchestrator-cloud"].includes(row.hostId) ||
			typeof row.id !== "string" || !row.id || typeof row.projectId !== "string" || !row.projectId) ||
		new Set(rows.map(row => JSON.stringify([row.hostId, row.id]))).size !== rows.length) {
		throw new Error("Expected 1–3000 synthetic workers with distinct host and worker keys");
	}

	const names = new Map();
	for (const { hostId, hostName } of rows) {
		if (typeof hostName !== "string" || !hostName.trim() || (names.has(hostId) && names.get(hostId) !== hostName)) {
			throw new Error("Expected one non-empty machine name per host");
		}
		names.set(hostId, hostName);
	}

	if (!names.has("lab-local")) {
		throw new Error("The paired board requires at least one lab-local worker");
	}

	const owners = new Set(rows.map(row => JSON.stringify([row.hostId, "owner-" + row.projectId])));
	if (rows.some(row => owners.has(JSON.stringify([row.hostId, row.id])))) {
		throw new Error("Worker ID collides with a generated orchestrator on the same host");
	}
}
