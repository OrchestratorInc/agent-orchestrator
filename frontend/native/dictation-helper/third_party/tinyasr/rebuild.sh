#!/bin/bash
# Rebuild lib/<arch>/libtinyasr.a and include/ from the pinned upstream
# tinyasr source. Requires cargo (Rust stable; the crate uses edition 2024)
# and rustup targets aarch64-apple-darwin + x86_64-apple-darwin. Network:
# fetches only the pinned commit, without upstream's model files.
set -euo pipefail

PINNED_REVISION="27a9038d667b49350b529dfcadb45c210f98be75"
UPSTREAM_URL="https://github.com/dkaraush/tinyasr.git"
DEPLOYMENT_TARGET="11.0"

VENDOR_DIR="$(cd "$(dirname "$0")" && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "${WORK_DIR}"' EXIT

export MACOSX_DEPLOYMENT_TARGET="${DEPLOYMENT_TARGET}"
command -v cargo >/dev/null || { echo "error: cargo not found (install Rust via https://rustup.rs)"; exit 1; }
rustup target add aarch64-apple-darwin x86_64-apple-darwin >/dev/null

git init -q "${WORK_DIR}/tinyasr"
git -C "${WORK_DIR}/tinyasr" remote add origin "${UPSTREAM_URL}"
git -C "${WORK_DIR}/tinyasr" fetch -q --filter=blob:none --depth 1 origin "${PINNED_REVISION}"
git -C "${WORK_DIR}/tinyasr" sparse-checkout init --cone
git -C "${WORK_DIR}/tinyasr" sparse-checkout set src include
git -C "${WORK_DIR}/tinyasr" checkout -q FETCH_HEAD

for arch in aarch64-apple-darwin x86_64-apple-darwin; do
    cargo build --quiet --release --features c-api --target "${arch}" \
        --manifest-path "${WORK_DIR}/tinyasr/Cargo.toml" \
        --target-dir "${WORK_DIR}/target"
done

mkdir -p "${VENDOR_DIR}/include" "${VENDOR_DIR}/lib/arm64" "${VENDOR_DIR}/lib/x86_64"
cp "${WORK_DIR}/tinyasr/include/tinyasr.h" "${WORK_DIR}/tinyasr/include/tinylid.h" "${VENDOR_DIR}/include/"

for pair in "aarch64-apple-darwin:arm64" "x86_64-apple-darwin:x86_64"; do
    triple="${pair%%:*}"
    mach_arch="${pair##*:}"
    cp "${WORK_DIR}/target/${triple}/release/libtinyasr.a" "${WORK_DIR}/${triple}.a"
    strip -x "${WORK_DIR}/${triple}.a"
    nm -gU "${WORK_DIR}/${triple}.a" 2>/dev/null | awk '{print $NF}' \
        | grep -E '^_(tinyasr|tinylid)_' | sort -u > "${WORK_DIR}/exported-${mach_arch}.txt"
    grep -q "_tinyasr_load_file" "${WORK_DIR}/exported-${mach_arch}.txt" \
        || { echo "error: tinyasr_load_file missing from ${triple} exports"; exit 1; }
    ld -r -arch "${mach_arch}" -platform_version macos "${DEPLOYMENT_TARGET}" "${DEPLOYMENT_TARGET}" \
        -exported_symbols_list "${WORK_DIR}/exported-${mach_arch}.txt" \
        -o "${WORK_DIR}/${triple}-merged.o" -force_load "${WORK_DIR}/${triple}.a"
    rm "${WORK_DIR}/${triple}.a"
    ar rcs "${WORK_DIR}/${triple}.a" "${WORK_DIR}/${triple}-merged.o"
    strip -x "${WORK_DIR}/${triple}.a"
    rm "${WORK_DIR}/${triple}-merged.o"
    cp "${WORK_DIR}/${triple}.a" "${VENDOR_DIR}/lib/${mach_arch}/libtinyasr.a"
done
echo "Done: ${VENDOR_DIR}/lib"
