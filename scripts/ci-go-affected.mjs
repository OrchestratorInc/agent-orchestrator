import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const GO_MODULE = 'github.com/OrchestratorInc/agent-orchestrator/backend';

export const DEDICATED_STORAGE_PACKAGES = [
  './internal/storage/sqlite',
  './internal/service/chat',
  './internal/session_manager',
  './internal/storage/sqlite/store',
];

// Fast repo-wide audit packages that walk backend/ source files via filepath.WalkDir
// without importing the packages they inspect.
export const ALWAYS_RUN_CORE_PACKAGES = [
  './internal/observe/sentryobs',
  './internal/sessionartifacts',
];

const DEDICATED_IMPORT_PATHS = new Set(
  DEDICATED_STORAGE_PACKAGES.map(rel => `${GO_MODULE}/${rel.slice(2)}`),
);

const SINGLE_SHARD_THRESHOLD = 35;
const FULL_CORE_THRESHOLD = 100;
const FULL_GO_TRIGGERS = /^(backend\/(go\.mod|go\.sum)|go\.work(\.sum)?|\.github\/(workflows|actions|scripts)\/|scripts\/ci-(lanes|go-affected)\.mjs$)/;

export function extractModuleImports(src, mod = GO_MODULE) {
  const out = new Set();
  let i = 0;
  const n = src.length;
  const skip = () => {
    while (i < n) {
      if (/\s/.test(src[i])) { i++; continue; }
      if (src[i] === '/' && src[i + 1] === '/') {
        while (i < n && src[i] !== '\n') i++;
        continue;
      }
      if (src[i] === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      break;
    }
  };
  const skipSemicolons = () => {
    while (true) {
      skip();
      if (src[i] === ';') { i++; continue; }
      break;
    }
  };
  const readStr = () => {
    const q = src[i++];
    let s = '';
    while (i < n && src[i] !== q) {
      if (src[i] === '\\' && q === '"') i++;
      s += src[i++];
    }
    if (i < n) i++;
    return s;
  };
  const record = p => {
    if (p === mod || p.startsWith(`${mod}/`)) out.add(p);
  };

  skip();
  if (src.slice(i, i + 7) === 'package' && /\s/.test(src[i + 7] || '')) {
    i += 7;
    skip();
    while (i < n && /\w/.test(src[i])) i++;
  }
  while (i < n) {
    skipSemicolons();
    if (src.slice(i, i + 6) !== 'import' || /\w/.test(src[i + 6] || '')) break;
    i += 6;
    skip();
    if (src[i] === '(') {
      i++;
      while (i < n) {
        skipSemicolons();
        if (src[i] === ')') { i++; break; }
        if (src[i] !== '"' && src[i] !== '`') {
          while (i < n && !/[\s"`);]/.test(src[i])) i++;
          skip();
        }
        if (src[i] === '"' || src[i] === '`') record(readStr());
        else i++;
      }
    } else {
      if (src[i] !== '"' && src[i] !== '`') {
        while (i < n && !/[\s"`\n;]/.test(src[i])) i++;
        skip();
      }
      if (src[i] === '"' || src[i] === '`') record(readStr());
    }
  }
  return out;
}

export function buildGoGraph(backendRoot, mod = GO_MODULE) {
  const packages = new Set();
  const revProd = new Map();
  const revTest = new Map();

  const addRev = (map, dep, importer) => {
    let set = map.get(dep);
    if (!set) {
      set = new Set();
      map.set(dep, set);
    }
    set.add(importer);
  };

  const walk = dir => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const goFiles = entries.filter(e => e.isFile() && e.name.endsWith('.go'));
    if (goFiles.length > 0) {
      const rel = relative(backendRoot, dir).replaceAll('\\', '/');
      const pkg = rel ? `${mod}/${rel}` : mod;
      packages.add(pkg);
      for (const file of goFiles) {
        const rev = file.name.endsWith('_test.go') ? revTest : revProd;
        const src = readFileSync(join(dir, file.name), 'utf8');
        for (const imp of extractModuleImports(src, mod)) {
          if (imp !== pkg) addRev(rev, imp, pkg);
        }
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'testdata' && entry.name !== 'vendor' && !entry.name.startsWith('.')) {
        walk(join(dir, entry.name));
      }
    }
  };

  walk(backendRoot);

  // backend/e2e builds ./cmd/ao and ./cmd/ao-chat-host via `go build` subprocesses
  // rather than importing them directly; wire synthetic reverse-test edges so any
  // change affecting those binaries runs ./e2e in backend-core.
  const e2ePkg = `${mod}/e2e`;
  if (packages.has(e2ePkg)) {
    for (const binPkg of [`${mod}/cmd/ao`, `${mod}/cmd/ao-chat-host`]) {
      if (packages.has(binPkg)) addRev(revTest, binPkg, e2ePkg);
    }
  }

  return { packages, revProd, revTest };
}

export function fullGoTargets() {
  return {
    corePackages: 'all',
    coreShards: [0, 1, 2],
    storagePackages: DEDICATED_STORAGE_PACKAGES.join(' '),
  };
}

export function pickGoTargets({ full, lanes, files = [], graph, goLaneRules = [], mod = GO_MODULE }) {
  if (!lanes.includes('go')) {
    return { corePackages: '', coreShards: [0], storagePackages: '' };
  }
  if (full || !graph || files.length === 0) {
    return fullGoTargets();
  }

  const paths = files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  if (paths.some(path => FULL_GO_TRIGGERS.test(path))) {
    return fullGoTargets();
  }

  // Non-backend files that triggered the go lane (contracts, schema.ts, package.json, etc.) fail open to full.
  const nonBackendGoRules = goLaneRules.filter(rule => rule.source !== '^backend\\/');
  const outsideBackendTriggered = paths.some(path =>
    !path.startsWith('backend/') &&
    (nonBackendGoRules.length > 0
      ? nonBackendGoRules.some(rule => rule.test(path))
      : /^(contracts\/session-start-interface\.json|frontend\/scripts\/prepare-cloudflared\.mjs|frontend\/src\/api\/schema\.ts|package(-lock)?\.json)$/.test(path)),
  );
  if (outsideBackendTriggered) {
    return fullGoTargets();
  }

  const backendFiles = paths.filter(path => path.startsWith('backend/'));
  if (backendFiles.length === 0) {
    return fullGoTargets();
  }

  const prodSeeds = new Set();
  const testOnlySeeds = new Set();
  for (const path of backendFiles) {
    const relDir = path.slice('backend/'.length).split('/').slice(0, -1).join('/');
    if (path.endsWith('.go')) {
      // Exact directory match required for .go files so deleted/renamed packages fail open.
      const pkg = relDir ? `${mod}/${relDir}` : mod;
      if (!graph.packages.has(pkg)) {
        return fullGoTargets();
      }
      if (path.endsWith('_test.go')) testOnlySeeds.add(pkg);
      else prodSeeds.add(pkg);
      continue;
    }
    // Non-.go files (SQL migrations, embedded fixtures, testdata) map to the nearest
    // subdirectory package; root-level files like backend/sqlc.yaml fail open.
    let dir = relDir;
    while (dir && !graph.packages.has(`${mod}/${dir}`)) {
      dir = dir.split('/').slice(0, -1).join('/');
    }
    if (!dir) {
      return fullGoTargets();
    }
    prodSeeds.add(`${mod}/${dir}`);
  }

  // Transitive closure only follows non-test imports; _test.go files cannot be imported by other packages.
  const prodAffected = new Set(prodSeeds);
  const queue = [...prodSeeds];
  while (queue.length > 0) {
    const cur = queue.pop();
    for (const importer of graph.revProd.get(cur) || []) {
      if (!prodAffected.has(importer)) {
        prodAffected.add(importer);
        queue.push(importer);
      }
    }
  }

  const affected = new Set([...prodAffected, ...testOnlySeeds]);
  for (const pkg of prodAffected) {
    for (const importer of graph.revTest.get(pkg) || []) {
      affected.add(importer);
    }
  }
  if (prodSeeds.size > 0) {
    for (const rel of ALWAYS_RUN_CORE_PACKAGES) {
      const auditPkg = `${mod}/${rel.slice(2)}`;
      if (graph.packages.has(auditPkg)) affected.add(auditPkg);
    }
  }

  const storageHit = DEDICATED_STORAGE_PACKAGES.filter(rel =>
    affected.has(`${mod}/${rel.slice(2)}`),
  );
  const coreHit = [...affected]
    .filter(pkg => !DEDICATED_IMPORT_PATHS.has(pkg))
    .map(pkg => (pkg === mod ? '.' : `./${pkg.slice(mod.length + 1)}`))
    .sort();

  if (coreHit.length > FULL_CORE_THRESHOLD) {
    return {
      corePackages: 'all',
      coreShards: [0, 1, 2],
      storagePackages: storageHit.join(' '),
    };
  }

  const coreShards = coreHit.length <= SINGLE_SHARD_THRESHOLD ? [0] : [0, 1, 2];

  return {
    corePackages: coreHit.join(' '),
    coreShards,
    storagePackages: storageHit.join(' '),
  };
}
