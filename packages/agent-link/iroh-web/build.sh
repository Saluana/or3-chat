#!/bin/sh
set -eu
cd "$(dirname "$0")"

# Fast, offline CI check. Also run a clean build and compare dist on tool upgrades.
manifest() {
    shasum -a 256 Cargo.toml Cargo.lock rust-toolchain.toml build.sh src/*.rs dist/*.js dist/*.wasm dist/*.d.ts
}
if [ "${1:-}" = --check ]; then
    manifest | diff -u SHA256SUMS -
    exit
fi

: "${CC_wasm32_unknown_unknown:?Set to a wasm-capable clang}"
: "${AR_wasm32_unknown_unknown:?Set to llvm-ar}"
: "${CARGO_TARGET_DIR:=$PWD/target}"
export CARGO_TARGET_DIR
[ "$(wasm-bindgen --version)" = "wasm-bindgen 0.2.130" ]
[ "$(wasm-opt --version)" = "wasm-opt version 134 (version_134.a)" ]
# Keep machine-specific paths out of panic strings and release files.
export RUSTFLAGS="--cfg getrandom_backend=\"wasm_js\" --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/src"
build() {
    cargo build --locked --release --target wasm32-unknown-unknown --features "$1"
    wasm-bindgen --target web --out-dir dist --out-name "$2" \
        "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/or3_iroh_web.wasm"
    wasm-opt -Oz --strip-debug --strip-producers "dist/$2_bg.wasm" -o "dist/$2_bg.wasm"
}
build noise noise
build transport iroh
manifest > SHA256SUMS
