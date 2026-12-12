import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, issueFor, siteImpactSection } from "./site-impact.mjs";

const body = (impact) =>
  `## What\n\nStuff.\n\n## Site impact\n\n<!-- guidance -->\n${impact}\n\n## Testing\n\n- ok\n`;

test("reads only the Site impact section, without comments", () => {
  assert.equal(
    siteImpactSection(body("`/mobile`: Tailscale now in stable")),
    "`/mobile`: Tailscale now in stable",
  );
  assert.equal(
    siteImpactSection("## Site impact\n\nlast section"),
    "last section",
  );
  assert.equal(siteImpactSection("## What\n\nno section"), "");
});

test("none, missing and an untouched template need no issue", () => {
  assert.equal(classify(body("none")).action, "none");
  assert.equal(classify(body("`none`")).action, "none");
  assert.equal(
    classify(body("None on its own; this PR sets up the process.")).action,
    "none",
  );
  assert.equal(classify(body("")).action, "missing");
  assert.equal(classify("## What\n\nno section").action, "missing");
  assert.equal(classify(null).action, "missing");
  assert.equal(
    classify(body("<!-- Pages on https://orchestrator.inc ... -->")).action,
    "missing",
  );
});

test("a linked ao-landing PR means the site is handled", () => {
  const impact =
    "`/mobile` updated in https://github.com/OrchestratorInc/ao-landing/pull/220";
  assert.equal(classify(body(impact)).action, "companion");
});

test("listed pages without a companion PR open an issue", () => {
  const impact =
    "- `/mobile`: Tailscale on iPhone moves from nightly to stable";
  const result = classify(body(impact));
  assert.equal(result.action, "issue");
  const issue = issueFor(
    {
      number: 1,
      title: "feat: x",
      html_url: "https://github.com/OrchestratorInc/agent-orchestrator/pull/1",
    },
    result.section,
  );
  assert.match(issue.title, /^Site update for agent-orchestrator #1: feat: x$/);
  assert.ok(issue.body.includes(impact));
});
