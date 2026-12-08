import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

export const GO_MODULE = 'github.com/aoagents/agent-orchestrator/backend';

export const DEDICATED_STORAGE_PACKAGES = [
  './internal/storage/sqlite',
  './internal/service/chat',
  './internal/session_manager',
  './internal/storage/sqlite/store',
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
    skip();
    if (src.slice(i, i + 6) !== 'import' || /\w/.test(src[i + 6] || '')) break;
    i += 6;
    skip();
    if (src[i] === '(') {
      i++;
      while (i < n) {
        skip();
        if (src[i] === ')') { i++; break; }
        if (src[i] !== '"' && src[i] !== '`') {
          while (i < n && !/[\s"`)]/.test(src[i])) i++;
          skip();
        }
        if (src[i] === '"' || src[i] === '`') record(readStr());
        else i++;
      }
    } else {
      if (src[i] !== '"' && src[i] !== '`') {
        while (i < n && !/[\s"`\n]/.test(src[i])) i++;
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
  return { packages, revProd, revTest };
}

export function fullGoTargets() {
  return {
    corePackages: 'all',
    coreShards: [0, 1, 2],
    storagePackages: DEDICATED_STORAGE_PACKAGES.join(' '),
  };
}

export function pickGoTargets({ full, lanes, files = [], graph, mod = GO_MODULE }) {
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
  const goLaneOutsideBackend = paths.some(path =>
    !path.startsWith('backend/') &&
    (/^(contracts\/session-start-interface\.json|frontend\/scripts\/prepare-cloudflared\.mjs|frontend\/src\/api\/schema\.ts|package(-lock)?\.json)$/.test(path)),
  );
  if (goLaneOutsideBackend) {
    return fullGoTargets();
  }

  const backendFiles = paths.filter(path => path.startsWith('backend/'));
  if (backendFiles.length === 0) {
    return fullGoTargets();
  }

  const prodSeeds = new Set();
  const testOnlySeeds = new Set();
  for (const path of backendFiles) {
    let dir = path.slice('backend/'.length).split('/').slice(0, -1).join('/');
    while (dir && !graph.packages.has(`${mod}/${dir}`)) {
      dir = dir.split('/').slice(0, -1).join('/');
    }
    const pkg = dir && graph.packages.has(`${mod}/${dir}`)
      ? `${mod}/${dir}`
      : (graph.packages.has(mod) ? mod : null);
    if (!pkg) {
      return fullGoTargets();
    }
    if (path.endsWith('_test.go')) {
      testOnlySeeds.add(pkg);
    } else {
      prodSeeds.add(pkg);
    }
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
