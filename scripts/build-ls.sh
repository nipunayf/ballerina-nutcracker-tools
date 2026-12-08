#!/usr/bin/env bash
set -euo pipefail

: "${LS_SOURCE_DIR:?Set LS_SOURCE_DIR to the Go language server checkout}"
source_dir="$(cd "$LS_SOURCE_DIR" && pwd)"
output_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/dist"
mkdir -p "$output_dir"

# Build and shim lookup must use the same source-selected Go toolchain.
cd "$source_dir"
export GOTOOLCHAIN=go1.27.3
export GOEXPERIMENT=greenteagc
export GOGC=1000
GOOS=js GOARCH=wasm go build -trimpath -o "$output_dir/ballerina-ls.wasm" ./ls/cmd/wasm
GOOS=js GOARCH=wasm go build -trimpath -o "$output_dir/ballerina-runner.wasm" ./ls/cmd/runnerwasm
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$output_dir/wasm_exec.js"
