# Dictation runtime locks

These files pin Python 3.12.16 wheels for uv 0.14.0. The daemon installs the listed packages with `--require-hashes --only-binary :all: --no-deps`. It rebuilds the environment when the lock changes and reuses verified model downloads. Changing only the Python version affects new environments; existing ones keep theirs until their lock changes.

To refresh, put the roots below in a requirements input file, one requirement per line. Run `uv pip compile <input> --python-version 3.12.16 --python-platform <target> --generate-hashes --no-header --no-annotate -o <lock>` for each target.

| Lock | Roots | Target and options |
| --- | --- | --- |
| gguf | `transcribe-cpp==0.4.1`, `transcribe-cpp-native==0.4.1` | Resolve on Windows x86-64. Both releases include hashes for the supported platforms. |
| fermion-windows-amd64 | `fermion-research==0.2.15` | `x86_64-pc-windows-msvc`, `--torch-backend cpu` |
| fermion-linux | `fermion-research==0.2.15` | `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu`, `--torch-backend cpu`. Check that the two resolutions match. |
| fermion-darwin-amd64 | `fermion-research==0.2.15` | `x86_64-apple-darwin` |
| fermion-darwin-arm64 | `fermion-research[mlx]==0.2.15` | `aarch64-apple-darwin`, with `MACOSX_DEPLOYMENT_TARGET=14.0` and `--override` pointing to a file containing `torch ; sys_platform == "never"`. Phonon uses MLX on Apple silicon (macOS 14+). |
| fermion-darwin-arm64-cpu | `fermion-research==0.2.15` | `aarch64-apple-darwin`, with `MACOSX_DEPLOYMENT_TARGET=12.0` and `--torch-backend cpu`. CPU-torch fallback for Apple silicon on macOS 12 and 13. |

Verify each lock with `uv pip install --dry-run --target <empty-directory> --python-version 3.12.16 --python-platform <target> --require-hashes --only-binary :all: --no-deps -r <lock>`. Use the same CPU Torch index for the Linux and Windows Fermion checks. For native checks, install in a fresh environment and import the speech worker's dependencies.
