// Dedicated Electron Forge Vite main-process worker bundle entry for the
// QuickJS browser REPL sandbox. Built to `.vite/build/browser-repl-worker.js`
// beside `main.js` and unpacked from app.asar so Node's worker_threads can load
// it and @jitl/quickjs-wasmfile-release-sync's .wasm module directly from disk.
import "@ao/browser-engine-optional/repl/worker";
