# TinyASR vendor

Static TinyASR libraries for the macOS dictation helper, built from
<https://github.com/dkaraush/tinyasr> at the pinned revision in `rebuild.sh`
(27a9038d667b49350b529dfcadb45c210f98be75), deployment target macOS 11.0 to
match the helper's `LSMinimumSystemVersion`. Archives are stripped and
partially linked so only the `tinyasr_*`/`tinylid_*` C symbols are exported.

TinyASR, including the model files it decodes, is licensed under the GNU
General Public License v3.0 or later — see `LICENSE` in this directory and
the upstream license notice (<https://github.com/dkaraush/tinyasr/blob/main/LICENSE>).
Voice activity detection uses Silero VAD (MIT). Distributing an application
built with this library has license implications the project must resolve
before release; see the dictation TinyASR proposal issue.

Regenerate with `./rebuild.sh` (requires cargo and the macOS Rust targets).
