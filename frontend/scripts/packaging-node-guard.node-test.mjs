import assert from "node:assert/strict";
import { test } from "node:test";
import { packagingNodeError } from "./packaging-node-guard.mjs";

const argv = ["node", "electron-forge", "package"];

test("refuses to package on a Node newer than 24", () => {
	const message = packagingNodeError({ nodeVersion: "26.8.2", argv, env: {} });
	assert.match(message, /needs Node 24, but this is Node 26\.8\.2/);
});

test("packages on Node 24 and leaves older Node alone", () => {
	assert.equal(packagingNodeError({ nodeVersion: "24.22.3", argv, env: {} }), null);
	assert.equal(packagingNodeError({ nodeVersion: "22.23.5", argv: ["node", "forge", "make"], env: {} }), null);
});

test("does not block non-packaging commands or an explicit override", () => {
	assert.equal(packagingNodeError({ nodeVersion: "26.8.2", argv: ["node", "electron-forge", "start"], env: {} }), null);
	assert.equal(packagingNodeError({ nodeVersion: "26.8.2", argv, env: { AO_ALLOW_UNSUPPORTED_NODE: "1" } }), null);
});
