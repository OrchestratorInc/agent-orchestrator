import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const BLOCKING = new Set(['moderate', 'high', 'critical']);

// No fixed release exists for these. Remove an entry when its parent moves off the affected range.
const ACCEPTED = [
  {
    dir: 'frontend',
    id: 'GHSA-rfgr-cjwv-66j6',
    node: 'node_modules/electron-updater/node_modules/semver',
    reason: "electron-updater pins semver ~7.7.3; it parses only versions from Orchestrator's own release feed",
  },
  {
    dir: 'frontend/acp-runtime',
    id: 'GHSA-mrhx-c7xc-m3w5',
    node: 'node_modules/@anthropic-ai/sandbox-runtime/node_modules/zod',
    reason: 'sandbox-runtime pins zod ^3.25; Orchestrator writes the sandbox config it validates',
  },
];

export const SHIPPED = [
  { dir: 'frontend', args: ['--omit=dev'] },
  { dir: 'frontend', args: [], only: ['electron'] },
  { dir: 'frontend/acp-runtime', args: ['--omit=dev'] },
];

export function judge(report, { dir, only, accepted = ACCEPTED }) {
  if (report.error || !report.vulnerabilities) {
    throw new Error(`npm audit returned no vulnerability report for ${dir}`);
  }
  const blocking = [];
  const waived = [];
  for (const { name, nodes, via } of Object.values(report.vulnerabilities)) {
    if (only && !only.includes(name)) continue;
    for (const advisory of via) {
      if (typeof advisory === 'string' || !BLOCKING.has(advisory.severity)) continue;
      const id = advisory.url.split('/').pop();
      for (const node of nodes) {
        const waiver = accepted.find(entry => entry.dir === dir && entry.id === id && entry.node === node);
        (waiver ? waived : blocking).push({ dir, id, node, severity: advisory.severity, range: advisory.range, title: advisory.title, reason: waiver?.reason });
      }
    }
  }
  return { blocking, waived };
}

function audit({ dir, args }) {
  const { stdout } = spawnSync('npm', ['audit', '--json', ...args], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
  try {
    return JSON.parse(stdout);
  } catch {
    return {};
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let failed = false;
  const used = new Set();
  for (const target of SHIPPED) {
    const { blocking, waived } = judge(audit(target), target);
    for (const { dir, id, node, severity, reason } of waived) {
      used.add(`${dir} ${id} ${node}`);
      console.log(`accepted: ${dir} ${node} ${id} (${severity}): ${reason}`);
    }
    for (const { dir, id, node, severity, range, title } of blocking) {
      failed = true;
      console.log(`::error::${dir} ${node} ${id} (${severity}, ${range}): ${title}`);
    }
  }
  for (const { dir, id, node } of ACCEPTED) {
    if (!used.has(`${dir} ${id} ${node}`)) console.log(`::warning::Remove the stale accepted advisory ${id} for ${dir} ${node}`);
  }
  process.exitCode = failed ? 1 : 0;
}
