import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const THRESHOLDS = {
  newFiles: 1,
  netCases: 8,
  netLines: 150,
};

const SUITE_LABELS = {
  go: 'Go unit',
  'go-e2e': 'Go E2E',
  vitest: 'Frontend Vitest',
  node: 'Node test',
  playwright: 'Playwright E2E',
  mobile: 'Mobile',
  other: 'Other tests',
};

const GO_CASE_RE = /^(?:func\s+(?:Test|Fuzz)\w+\s*\(|.*\bt\.Run\s*\()/;
const JS_CASE_RE = /\b(?:it|test)(?:\.(?:only|skip|concurrent|todo|each))?\s*\(/;

export function classifyTestFile(path) {
  if (!path) return null;
  if (/^backend\/e2e\/.+_test\.go$/.test(path) || /^backend\/internal\/cli\/.*e2e.*_test\.go$/.test(path)) {
    return 'go-e2e';
  }
  if (/^backend\/.+_test\.go$/.test(path)) {
    return 'go';
  }
  if (/^(?:frontend\/e2e|test\/e2e-pod)\/.+\.spec\.[cm]?[jt]sx?$/.test(path)) {
    return 'playwright';
  }
  if (/^(?:frontend|packages|scripts|\.github\/scripts)\/.+\.node-test\.[cm]?[jt]sx?$/.test(path)) {
    return 'node';
  }
  if (/^frontend\/.+\.test\.[cm]?[jt]sx?$/.test(path)) {
    return 'vitest';
  }
  if (/^packages\/mobile\/.+\.test\.[cm]?[jt]sx?$/.test(path)) {
    return 'mobile';
  }
  if (/^(?:packages|scripts|\.github\/scripts)\/.+\.test\.[cm]?[jt]sx?$/.test(path) || /^(?:scripts|\.github\/scripts)\/.+\.test\.sh$/.test(path)) {
    return 'other';
  }
  return null;
}

export function isHighBootCostSuite(suite) {
  return suite === 'vitest' || suite === 'playwright';
}

export function countPatchTestCases(filename, patch = '') {
  if (!patch) return { added: 0, deleted: 0 };
  const isGo = filename.endsWith('.go');
  const caseRe = isGo ? GO_CASE_RE : JS_CASE_RE;
  let added = 0;
  let deleted = 0;

  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    const sign = line[0];
    if (sign !== '+' && sign !== '-') continue;
    const body = line.slice(1).trim();
    if (!body || body.startsWith('//') || body.startsWith('*') || body.startsWith('/*')) continue;
    if (!caseRe.test(body)) continue;
    if (sign === '+') added += 1;
    else deleted += 1;
  }

  return { added, deleted };
}

export function analyzeTestDelta(files) {
  const bySuite = {};
  const newFiles = [];
  const newHighCostFiles = [];
  const removedFiles = [];
  const modifiedFiles = [];

  let addedLines = 0;
  let deletedLines = 0;
  let addedCases = 0;
  let deletedCases = 0;

  for (const file of files) {
    const suite = classifyTestFile(file.filename) ?? classifyTestFile(file.previous_filename);
    if (!suite) continue;

    const add = Number(file.additions ?? 0);
    const del = Number(file.deletions ?? 0);
    const cases = countPatchTestCases(file.filename || file.previous_filename, file.patch);

    addedLines += add;
    deletedLines += del;
    addedCases += cases.added;
    deletedCases += cases.deleted;

    if (!bySuite[suite]) {
      bySuite[suite] = { files: 0, newFiles: 0, removedFiles: 0, addedLines: 0, deletedLines: 0, netCases: 0 };
    }
    const bucket = bySuite[suite];
    bucket.files += 1;
    bucket.addedLines += add;
    bucket.deletedLines += del;
    bucket.netCases += cases.added - cases.deleted;

    if (file.status === 'added') {
      newFiles.push({ filename: file.filename, suite, additions: add, cases: cases.added });
      bucket.newFiles += 1;
      if (isHighBootCostSuite(suite)) {
        newHighCostFiles.push({ filename: file.filename, suite });
      }
    } else if (file.status === 'removed') {
      removedFiles.push(file.filename);
      bucket.removedFiles += 1;
    } else {
      modifiedFiles.push(file.filename);
    }
  }

  const netLines = addedLines - deletedLines;
  const netCases = addedCases - deletedCases;
  const reasons = [];

  if (newFiles.length >= THRESHOLDS.newFiles) {
    const highCostSuffix = newHighCostFiles.length > 0
      ? ` (${newHighCostFiles.length} Vitest/Playwright with per-file boot cost)`
      : '';
    reasons.push(`${newFiles.length} new test file${newFiles.length === 1 ? '' : 's'}${highCostSuffix}`);
  }
  if (netCases >= THRESHOLDS.netCases) {
    reasons.push(`+${netCases} net test cases (threshold ${THRESHOLDS.netCases})`);
  }
  if (netLines >= THRESHOLDS.netLines) {
    reasons.push(`+${netLines} net test lines (threshold ${THRESHOLDS.netLines})`);
  }

  return {
    totalTestFiles: newFiles.length + removedFiles.length + modifiedFiles.length,
    newFiles,
    newHighCostFiles,
    removedFiles,
    modifiedFiles,
    addedLines,
    deletedLines,
    netLines,
    addedCases,
    deletedCases,
    netCases,
    bySuite,
    flagged: reasons.length > 0,
    reasons,
  };
}

function signed(n) {
  return n > 0 ? `+${n}` : `${n}`;
}

export function formatSummary(report) {
  if (report.totalTestFiles === 0) {
    return '### PR test delta\n\nNo test files changed (`Tests kept: none`).\n';
  }

  const lines = [
    '### PR test delta',
    '',
    `- **Files:** ${report.totalTestFiles} touched (${report.newFiles.length} added, ${report.removedFiles.length} removed)`,
    `- **Lines:** +${report.addedLines} / -${report.deletedLines} (net ${signed(report.netLines)})`,
    `- **Estimated cases:** +${report.addedCases} / -${report.deletedCases} (net ${signed(report.netCases)})`,
    '',
    '| Suite | Files | New | Lines (+/-) | Net cases |',
    '| --- | ---: | ---: | ---: | ---: |',
  ];

  for (const [suite, b] of Object.entries(report.bySuite)) {
    const label = SUITE_LABELS[suite] ?? suite;
    lines.push(`| ${label} | ${b.files} | ${b.newFiles} | +${b.addedLines} / -${b.deletedLines} | ${signed(b.netCases)} |`);
  }

  if (report.newFiles.length > 0) {
    lines.push('', '**New test files:**');
    for (const f of report.newFiles.slice(0, 20)) {
      const note = isHighBootCostSuite(f.suite) ? ' _(per-file Vitest/Playwright boot cost)_' : '';
      lines.push(`- \`${f.filename}\` (+${f.additions} lines, ~${f.cases} cases)${note}`);
    }
    if (report.newFiles.length > 20) {
      lines.push(`- ...and ${report.newFiles.length - 20} more`);
    }
  }

  if (report.flagged) {
    lines.push(
      '',
      `> **Keep-bar check:** ${report.reasons.join('; ')}. Confirm permanent tests clear the \`AGENTS.md\` keep bar rather than duplicating one-time fix proof.`,
    );
  }

  return lines.join('\n') + '\n';
}

export function formatNotice(report) {
  if (!report.flagged) return '';
  return `::notice title=Test growth review::${report.reasons.join('; ')}. Confirm permanent tests clear the AGENTS.md keep bar (or drop the new tests and report proof in the PR with Tests kept: none).`;
}

function readGitHubPullRequestFiles(repo, prNumber) {
  const raw = execFileSync(
    'gh',
    ['api', '--paginate', '--slurp', `repos/${repo}/pulls/${prNumber}/files`],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  const pages = JSON.parse(raw);
  return Array.isArray(pages[0]) ? pages.flat() : pages;
}

function readLocalDiffFiles(baseRef) {
  const statusRaw = execFileSync(
    'git',
    ['diff', '--name-status', '--find-renames', '-z', `${baseRef}...HEAD`],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const numstatRaw = execFileSync(
    'git',
    ['diff', '--numstat', '--find-renames', '-z', `${baseRef}...HEAD`],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );

  const statusTokens = statusRaw.split('\0');
  const statusMap = new Map();
  for (let i = 0; i < statusTokens.length; ) {
    const code = statusTokens[i++];
    if (!code) break;
    if (code[0] === 'R' || code[0] === 'C') {
      const prev = statusTokens[i++];
      const next = statusTokens[i++];
      statusMap.set(next, { status: 'renamed', previous_filename: prev });
    } else {
      const path = statusTokens[i++];
      const status = code[0] === 'A' ? 'added' : code[0] === 'D' ? 'removed' : 'modified';
      statusMap.set(path, { status });
    }
  }

  const numTokens = numstatRaw.split('\0');
  const files = [];
  for (let i = 0; i < numTokens.length; ) {
    const entry = numTokens[i++];
    if (!entry) break;
    const [addRaw, delRaw, pathPart] = entry.split('\t');
    let filename = pathPart;
    let previousFilename;
    if (pathPart === '') {
      previousFilename = numTokens[i++];
      filename = numTokens[i++];
    }
    const additions = addRaw === '-' ? 0 : Number(addRaw);
    const deletions = delRaw === '-' ? 0 : Number(delRaw);
    const meta = statusMap.get(filename) ?? { status: 'modified', previous_filename: previousFilename };
    const suite = classifyTestFile(filename) ?? classifyTestFile(meta.previous_filename);
    if (!suite) continue;
    let patch = '';
    try {
      patch = execFileSync(
        'git',
        [
          'diff',
          '--unified=0',
          '--find-renames',
          `${baseRef}...HEAD`,
          '--',
          ...(meta.previous_filename ? [meta.previous_filename, filename] : [filename]),
        ],
        { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      );
    } catch {
      patch = '';
    }
    files.push({ filename, previous_filename: meta.previous_filename, status: meta.status, additions, deletions, patch });
  }

  return files;
}

function main() {
  const args = process.argv.slice(2);
  const baseIdx = args.indexOf('--base');
  let files;

  if (baseIdx !== -1 && args[baseIdx + 1]) {
    files = readLocalDiffFiles(args[baseIdx + 1]);
  } else if (process.env.GITHUB_EVENT_NAME === 'pull_request' && process.env.PR && process.env.GITHUB_REPOSITORY) {
    files = readGitHubPullRequestFiles(process.env.GITHUB_REPOSITORY, process.env.PR);
  } else {
    return;
  }

  const report = analyzeTestDelta(files);
  const summary = formatSummary(report);
  process.stdout.write(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  const notice = formatNotice(report);
  if (notice) {
    process.stdout.write(notice + '\n');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
