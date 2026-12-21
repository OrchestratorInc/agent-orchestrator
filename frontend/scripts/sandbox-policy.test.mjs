import { expect, it } from "vitest";
import { allowsDownload } from "../acp-runtime/sandbox-policy.mjs";

it.each([
	["GET", "https://registry.npmjs.org/left-pad"],
	["HEAD", "http://proxy.golang.org/github.com/google/uuid/@v/list"],
	["GET", "http://sum.golang.org/latest"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod/58b3-github.com:klauspost:compress-v1.18.0.zip?Expires=1"],
])("allows %s %s", (method, url) => {
	expect(allowsDownload(method, url)).toBe(true);
});

it.each([
	["PUT", "https://registry.npmjs.org/left-pad"],
	["POST", "https://storage.googleapis.com/proxy-golang-org-prod/a.zip"],
	["PUT", "https://storage.googleapis.com/proxy-golang-org-prod/a.zip"],
	["GET", "https://storage.googleapis.com/"],
	["GET", "https://storage.googleapis.com/other-bucket/a.zip"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod-evil/a.zip"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod/../other-bucket/a.zip"],
	["GET", "https://storage.googleapis.com/proxy-golang-org-prod/%2e%2e/other-bucket/a.zip"],
	["GET", "https://proxy-golang-org-prod.storage.googleapis.com/a.zip"],
	["GET", "https://example.com/proxy-golang-org-prod/a.zip"],
])("refuses %s %s", (method, url) => {
	expect(allowsDownload(method, url)).toBe(false);
});
