import { describe, expect, it } from "vitest";
import { DESKTOP_DOWNLOADS, downloadUrl } from "./downloads";
import { expandComponents, installDownloadsMarkdown } from "./markdown-components";

describe("expandComponents", () => {
  it("turns <InstallDownloads /> into direct release download links", () => {
    const out = expandComponents("Start here.\n\n<InstallDownloads />\n\nThen open the app.");
    expect(out).not.toContain("<InstallDownloads");
    for (const { assets } of DESKTOP_DOWNLOADS) {
      for (const [, asset] of assets) expect(out).toContain(`(${downloadUrl(asset)})`);
    }
    expect(out).toContain(
      "- macOS Apple silicon: [Disk image](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg)",
    );
    expect(out.startsWith("Start here.\n\nDownload the latest")).toBe(true);
    expect(out.endsWith("\n\nThen open the app.")).toBe(true);
  });

  it("lists every platform once", () => {
    const items = installDownloadsMarkdown().split("\n").filter((line) => line.startsWith("- "));
    expect(items).toHaveLength(DESKTOP_DOWNLOADS.length);
  });

  it("turns cards into a list of absolute Markdown links", () => {
    const input = [
      "<Cards>",
      '  <Card title="Quickstart" description="Run one worker." href="/quickstart" />',
      "",
      '  <Card title="Remote" href="/configuration/remote-access#pairing" description="Pair a phone." />',
      "",
      '  <Card title="Home" href="/" />',
      "</Cards>",
    ].join("\n");
    expect(expandComponents(input)).toBe(
      [
        "- [Quickstart](https://docs.orchestrator.inc/quickstart.md): Run one worker.",
        "- [Remote](https://docs.orchestrator.inc/configuration/remote-access.md#pairing): Pair a phone.",
        "- [Home](https://docs.orchestrator.inc/index.md)",
      ].join("\n"),
    );
  });

  it("spells out <PlatformSupport /> statuses and its note", () => {
    const out = expandComponents('<PlatformSupport macos="full" linux="partial" windows="none" note="<>Agents vary.</>" />');
    expect(out).toBe(["Platform support:", "", "- macOS: Supported", "- Linux: Limited", "- Windows: Not supported", "", "Agents vary."].join("\n"));
  });

  it("leaves components inside fenced code blocks alone", () => {
    const input = ["```mdx", "<InstallDownloads />", '<Card title="x" href="/x" />', "```"].join("\n");
    expect(expandComponents(input)).toBe(input);
  });

  it("leaves components inside a fence that starts in a list item alone", () => {
    const input = ["* ```mdx", "  <InstallDownloads />", "  ```", "", "<InstallDownloads />"].join("\n");
    const out = expandComponents(input);
    expect(out.startsWith(["* ```mdx", "  <InstallDownloads />", "  ```", ""].join("\n"))).toBe(true);
    expect(out).toContain("Download the latest Orchestrator desktop release:");
    expect(out.match(/<InstallDownloads/g)).toHaveLength(1);
  });

  it("does not close a fence on a list-marker line inside it", () => {
    const input = ["```mdx", "- ```", "<InstallDownloads />", "```", "<InstallDownloads />"].join("\n");
    const out = expandComponents(input);
    expect(out.startsWith(["```mdx", "- ```", "<InstallDownloads />", "```", ""].join("\n"))).toBe(true);
    expect(out.match(/<InstallDownloads/g)).toHaveLength(1);
  });

  it("closes a fence opened inside a block quote", () => {
    const input = ["> ```mdx", "> <InstallDownloads />", "> ```", "", "<InstallDownloads />"].join("\n");
    const out = expandComponents(input);
    expect(out.startsWith(["> ```mdx", "> <InstallDownloads />", "> ```", ""].join("\n"))).toBe(true);
    expect(out.match(/<InstallDownloads/g)).toHaveLength(1);
  });

  it("ignores /> inside a quoted attribute when finding the end of a tag", () => {
    const input = ['<PlatformSupport note="<>Type />', 'on the next line</>" />'].join("\n");
    expect(expandComponents(input)).toBe(
      ["Platform support:", "", "- macOS: Supported", "- Linux: Supported", "- Windows: Supported", "", "Type />\non the next line"].join("\n"),
    );
  });

  it("converts tags that span several lines", () => {
    const input = ['<PlatformSupport macos="full" linux="full" windows="partial" note="<>First line', 'Second line</>" />', "", "Next."].join("\n");
    expect(expandComponents(input)).toBe(
      ["Platform support:", "", "- macOS: Supported", "- Linux: Supported", "- Windows: Limited", "", "First line\nSecond line", "", "Next."].join("\n"),
    );
    const card = ["<Cards>", '  <Card', '    title="Quickstart"', '    href="/quickstart"', "  />", "</Cards>"].join("\n");
    expect(expandComponents(card)).toBe("- [Quickstart](https://docs.orchestrator.inc/quickstart.md)");
  });

  it("turns the overview's landing components into plain Markdown", () => {
    const input = [
      '<Hero title="Get started">',
      "",
      "**Lead:** more.",
      "",
      "</Hero>",
      "",
      "<Actions>",
      '\t<Pill href="/installation" variant="primary">Download</Pill>',
      '\t<Pill href="https://github.com/x/y" variant="text">GitHub</Pill>',
      "</Actions>",
      "",
      '<SectionHeader id="s" title="What it does" href="/quickstart" label="Quickstart" />',
      "",
      "<FeatureGrid>",
      '\t<FeatureCard title="Review loop" description="Route changes back." href="/guides/review-loop" image="/docs/images/feat-review.jpg" alt="A review" />',
      '\t<FeatureCard title="CLI" description="Drive the daemon." href="/cli">',
      '\t\t<TerminalArt title="Terminal" lines={["ao setup --json"]} />',
      "\t</FeatureCard>",
      "</FeatureGrid>",
      "",
      '<AgentColumns agents={[{ id: "codex", name: "Codex", href: "/plugins/agents/codex" }]} />',
      "",
      '<Flow steps={["Add a project", "Start a session", "Merge"]} />',
      "",
      '<Flow steps="[&#x22;Pull request&#x22;, &#x22;Clean up&#x22;]" />',
      "",
      "Tail.",
    ].join("\n");
    expect(expandComponents(input).replace(/\n{3,}/g, "\n\n").trim()).toBe(
      [
        "**Lead:** more.",
        "",
        "- [Download](https://docs.orchestrator.inc/installation.md)",
        "- [GitHub](https://github.com/x/y)",
        "",
        "## What it does",
        "",
        "- [Review loop](https://docs.orchestrator.inc/guides/review-loop.md): Route changes back.",
        "- [CLI](https://docs.orchestrator.inc/cli.md): Drive the daemon.",
        "",
        "  ```sh",
        "  ao setup --json",
        "  ```",
        "",
        "| Agent | Terminal UI | Chat | Reviewer |",
        "| --- | --- | --- | --- |",
        "| [Codex](https://docs.orchestrator.inc/plugins/agents/codex.md) (`codex`) | Supported | Supported | Supported |",
        "",
        "Add a project → Start a session → Merge",
        "",
        "Pull request → Clean up",
        "",
        "Tail.",
      ].join("\n"),
    );
  });

  it("turns an annotated screenshot into the image and a numbered list", () => {
    const input = [
      '<Annotated src="/docs/images/desktop/board.jpg" alt="The board" width="2160" height="1350">',
      '  <Mark x="11.6" y="10.6" title="Search">',
      "    Opens the command palette.",
      "  </Mark>",
      "",
      '  <Mark x="8.3" y="24.1" title="Projects">',
      "    Each project lists its sessions. ",
      "",
      "    **+**",
      "",
      "     adds a project.",
      "  </Mark>",
      "</Annotated>",
      "",
      "Next paragraph.",
    ].join("\n");
    expect(expandComponents(input)).toBe(
      [
        "![The board](https://docs.orchestrator.inc/docs/images/desktop/board.jpg)",
        "",
        "1. **Search**: Opens the command palette.",
        "2. **Projects**: Each project lists its sessions. **+** adds a project.",
        "",
        "Next paragraph.",
      ].join("\n"),
    );
    expect(expandComponents('<Annotated src="/a.jpg" alt="Settings" width="10" height="10" />')).toBe("![Settings](https://docs.orchestrator.inc/a.jpg)");
  });

  it("turns a diagram into its label, one item per column and its caption", () => {
    const input = [
      '<Diagram label="How it connects" caption="Only the daemon opens SQLite.">',
      '  <DiagramColumn title="Clients">',
      '    <DiagramNode icon="dashboard" title="Desktop app" detail="Electron and React" />',
      "",
      '    <DiagramNode icon="terminal" title="ao CLI" />',
      "  </DiagramColumn>",
      "",
      '  <DiagramColumn title="Daemon">',
      '    <DiagramNode icon="server" title="Go daemon" detail="HTTP API" parts="[&#x22;SSE events&#x22;, &#x22;Terminal mux&#x22;]" />',
      "  </DiagramColumn>",
      "</Diagram>",
    ].join("\n");
    expect(expandComponents(input)).toBe(
      [
        "How it connects:",
        "",
        "1. **Clients**: Desktop app (Electron and React); ao CLI",
        "2. **Daemon**: Go daemon (HTTP API, SSE events, Terminal mux)",
        "",
        "Only the daemon opens SQLite.",
      ].join("\n"),
    );
  });

  it("unwraps steps, accordions and callouts, dedenting their content", () => {
    const input = [
      "## Heading",
      "",
      "<Steps>",
      "  <Step>",
      "    Do it.",
      "",
      "    ```bash",
      "    ao setup",
      "    ```",
      "  </Step>",
      "</Steps>",
      "",
      "<Accordions>",
      '  <Accordion title="The daemon is down">',
      "    Run `ao start`.",
      "  </Accordion>",
      "</Accordions>",
      "",
      '<Callout type="warn">',
      "  Back up first.",
      "</Callout>",
      "",
      "- a",
    ].join("\n");
    expect(expandComponents(input)).toBe(
      [
        "## Heading",
        "",
        "Do it.",
        "",
        "```bash",
        "ao setup",
        "```",
        "",
        "### The daemon is down",
        "",
        "Run `ao start`.",
        "",
        "**Warning**",
        "",
        "Back up first.",
        "",
        "- a",
      ].join("\n"),
    );
  });

  it("points site links at Markdown copies and leaves file links alone", () => {
    expect(expandComponents("See [forks](/guides/session-forks#at-a-turn) and ![b](/docs/images/b.png).")).toBe(
      "See [forks](https://docs.orchestrator.inc/guides/session-forks.md#at-a-turn) and ![b](/docs/images/b.png).",
    );
  });
});
