// Carries a merged PR's "Site impact" section to the private site repository
// (OrchestratorInc/ao-landing) as an issue, so contributors who cannot open a
// companion PR there still get the site updated. See AGENTS.md,
// "orchestrator.inc pages".

export const SITE_REPO = { owner: "OrchestratorInc", repo: "ao-landing" };

const COMPANION_PR =
  /https:\/\/github\.com\/OrchestratorInc\/ao-landing\/pull\/\d+/i;

/** The text under "## Site impact", without HTML comments, or "" if absent. */
export function siteImpactSection(body) {
  const text = (body ?? "").replace(/<!--[\s\S]*?-->/g, "");
  const match =
    /^##[ \t]+Site impact[ \t]*$([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/im.exec(text);
  return match ? match[1].trim() : "";
}

/**
 * What to do with a merged PR's description:
 * - "missing": no Site impact section or it is empty;
 * - "none": the author wrote that nothing on the site changes;
 * - "companion": it links an ao-landing PR, so the site is already handled;
 * - "issue": it lists pages and facts that need a site update.
 */
export function classify(body) {
  const section = siteImpactSection(body);
  if (!section) return { action: "missing", section };
  if (/^[`*_\s]*none\b/i.test(section)) return { action: "none", section };
  if (COMPANION_PR.test(section)) return { action: "companion", section };
  return { action: "issue", section };
}

export function issueFor(pr, section) {
  return {
    title: `Site update for agent-orchestrator #${pr.number}: ${pr.title}`,
    body: [
      `${pr.html_url} merged and changes what orchestrator.inc says. Its Site impact section:`,
      "",
      section,
      "",
      "Describe what shipped: if it is only in nightly builds so far, say so, and update the claim again when it reaches a stable release.",
    ].join("\n"),
  };
}

export async function run({ github, context, core }) {
  const pr = context.payload.pull_request;
  const { action, section } = classify(pr.body);
  if (action !== "issue") {
    core.info(`Site impact for #${pr.number}: ${action}; no issue needed.`);
    return;
  }
  const issue = issueFor(pr, section);
  const { data } = await github.rest.issues.create({ ...SITE_REPO, ...issue });
  core.notice(`Opened ${data.html_url} for #${pr.number}.`);
}
