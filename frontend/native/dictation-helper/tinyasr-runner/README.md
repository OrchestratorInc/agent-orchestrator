# ao-tinyasr — the separate TinyASR runner (optional, user-installed)

Orchestrator is Apache-2.0 and ships **no TinyASR code**: neither the
library nor the models are linked into or bundled with the app, daemon or
dictation helper. TinyASR dictation models are GPL-3.0, so recognition runs
in this separate program, built and installed by you, which the shipped
dictation helper drives over pipes (16 kHz PCM in, recognition events out).
Everything Orchestrator ships stays Apache-2.0; this runner, once you link
libtinyasr into it, is GPL-3.0 along with the library.

## Build it

Requires a C compiler and Rust (stable; the crate uses edition 2024):

```sh
# 1. Fetch the pinned upstream TinyASR source (library only, no model files).
git init tinyasr && cd tinyasr
git remote add origin https://github.com/dkaraush/tinyasr.git
git fetch --filter=blob:none --depth 1 origin 27a9038d667b49350b529dfcadb45c210f98be75
git sparse-checkout init --cone && git sparse-checkout set src include
git checkout FETCH_HEAD

# 2. Build libtinyasr for your architecture.
cargo build --release --features c-api
#    -> target/release/libtinyasr.a (add --target <triple> to cross-build)

# 3. Build the runner against it.
cc -O2 -I include ../path/to/this/directory/runner.c target/release/libtinyasr.a -o ao-tinyasr -lm -lz
```

## Install it

Put the resulting `ao-tinyasr` executable where Orchestrator looks for it,
in priority order:

1. the `AO_TINYASR_BIN` environment variable (absolute path), or
2. `<Orchestrator data dir>/dictation/tinyasr/ao-tinyasr` — the path shown
   in Settings → Dictation when the runner is missing.

The TinyASR models themselves are downloaded by Orchestrator from
Hugging Face (`TelegramMessenger/TinyASR`) when you install a pack in
Settings → Dictation; they are runtime data, not part of the app bundle.

## Protocol

`ao-tinyasr <packDir> [--check]` — loads `<packDir>/model.tzf` (plus the
shared `silero_vad.onnx` and optional `tinypar.tpar` beside the pack),
prints `{"type":"ready"}`, then reads Int16 little-endian 16 kHz mono PCM
from stdin, forwarding libtinyasr's session event arrays as JSON lines,
and a final finish array at EOF. `--check` loads and exits after `ready`.
