#!/usr/bin/env bash
# Rebuild only on a trusted builder after fetching the pinned crates.
set -euo pipefail
cd "$(dirname "$0")"
[[ $(rustc --version) == "rustc 1.85.1 (4eb161250 2025-03-15)" ]]
[[ $(cargo --version) == "cargo 1.85.1 (d73d2caf9 2024-12-31)" ]]
export CARGO_HOME="$(realpath "${CARGO_HOME:-$HOME/.cargo}")"
export RUSTFLAGS="--remap-path-prefix=$CARGO_HOME/registry/src=/cargo --remap-path-prefix=$PWD=/invaria"
export CARGO_TARGET_DIR
CARGO_TARGET_DIR=$(mktemp -d)
trap 'rm -rf "$CARGO_TARGET_DIR"' EXIT
cargo rustc --frozen --target wasm32-unknown-unknown --release -- -C link-arg=--max-memory=67108864
wasm="$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/invaria_mbe.wasm"
if [[ ${1:-} = --write ]]; then
    cp "$wasm" engine.wasm
    chmod 644 engine.wasm
    sha256sum engine.wasm > engine.sha256
else
    cmp "$wasm" engine.wasm
    sha256sum -c engine.sha256
fi
