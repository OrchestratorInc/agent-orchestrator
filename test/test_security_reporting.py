"""Run with python3 test/test_security_reporting.py (PyYAML and markdown-it-py)."""

import unittest
from pathlib import Path

import yaml
from markdown_it import MarkdownIt


ROOT = Path(__file__).resolve().parents[1]
FORMS = ROOT / ".github/ISSUE_TEMPLATE"
REPO = "https://github.com/OrchestratorInc/agent-orchestrator"
POLICY = f"{REPO}/blob/main/SECURITY.md"


def links(markdown):
    return [
        child.attrGet("href")
        for token in MarkdownIt().parse(markdown)
        for child in token.children or []
        if child.type == "link_open"
    ]


class SecurityReportingTests(unittest.TestCase):
    def test_docs_link_to_policy(self):
        for name in ("README.md", "CONTRIBUTING.md"):
            with self.subTest(name=name):
                self.assertIn("SECURITY.md", links((ROOT / name).read_text()))

    def test_issue_chooser_and_bug_form_route_to_policy_before_public_input(self):
        chooser = yaml.safe_load((FORMS / "config.yml").read_text())
        self.assertIn(POLICY, [item["url"] for item in chooser["contact_links"]])
        form = yaml.safe_load((FORMS / "bug_report.yml").read_text())
        first = form["body"][0]
        self.assertEqual(first["type"], "markdown")
        self.assertIn(POLICY, links(first["attributes"]["value"]))

    def test_policy_has_a_contact_even_when_github_reporting_is_disabled(self):
        targets = links((ROOT / "SECURITY.md").read_text())
        self.assertIn(f"{REPO}/security", targets)
        self.assertIn("mailto:prateek@orchestrator.inc", targets)
        self.assertNotIn(f"{REPO}/security/advisories/new", targets)


if __name__ == "__main__":
    unittest.main()
