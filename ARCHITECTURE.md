# Nutcracker

`ballerina.nutcracker` is a web-only VS Code extension. It contributes the
`ballerina` language (`.bal`), the production language configuration, and the
unchanged production TextMate grammar with scope `source.ballerina`. The grammar
comes from the Apache-2.0 Ballerina grammar project. There is no desktop `main`,
custom command, setting, Node.js runtime dependency, or child process.

## Entry points and messages

- `src/web/extension.ts` runs in VS Code's browser extension host. It reads the
  saved workspace files and the WASM binary using `vscode.workspace.fs`, creates
  the worker from an extension URI, and starts `vscode-languageclient/browser`
  9.0.1 only after the worker acknowledges the initial snapshot and server start.
- `src/web/worker.ts` runs the Go WASM program. Its bundle starts with the matching
  `wasm_exec.js` shim. It constructs `Go`, instantiates the transferred bytes,
  installs `onLanguageServerReady`, and calls `go.run` without awaiting its
  lifetime promise. Once ready, it replaces the snapshot and starts the server
  exactly once.
- The worker's ordinary message channel carries JSON-RPC objects for the browser
  language client. The worker converts objects to JSON text for
  `sendLanguageServerMessage` and converts server JSON text back to objects.
  Go, not JavaScript, owns `Content-Length` framing.
- A transferred `MessagePort` carries startup, snapshot acknowledgements, and
  errors separately, so those messages cannot enter the client's JSON-RPC reader.
  Startup has a 30-second deadline. Failure terminates the worker and displays a
  VS Code error message. The browser test uses a worker that never signals ready
  to verify this path without waiting for the production deadline.

The Go host interface is unchanged: `languageServerReady`,
`onLanguageServerReady`, `updateLanguageServerFiles(entries)`,
`startLanguageServer(callback)`, and `sendLanguageServerMessage(json)`.
The three functions return promises. The LS supplies diagnostics, completion,
and signature help only. Standard and language libraries are embedded in WASM.

## Saved files, buffers, and URIs

`src/web/workspaceFiles.ts` recursively reads `.bal` and `.toml` files from the
first workspace folder through the VS Code filesystem. Each entry has a relative
`path`, text `content`, and `isDir: false`; Go infers parent directories.
This saved-file snapshot is sent before the client can send `initialize`.
Unsaved documents use the client's ordinary didOpen/didChange synchronization.

A manually owned filesystem watcher serializes create/change/delete events:
read the full saved snapshot, wait for the worker to acknowledge replacement,
then send `workspace/didChangeWatchedFiles`. No automatic client watcher is used.
This lets the LS discover saved sibling files before it recompiles the package.

The client's `uriConverters` map the workspace root to `file:///workspace` and
back, retaining relative paths, including spaces and nested paths. This works
with the `vscode-test-web` scheme as well as other workspace filesystem schemes.
Browser diagnostics are asserted against the original workspace URI, proving
both conversion directions. Multiple workspace folders and files outside the
workspace are not supported by this initial extension.

## Build outputs

```sh
npm ci
LS_SOURCE_DIR=/absolute/path/to/ls-checkout npm run build:ls
npm run build
npm test
```

`scripts/build-ls.sh` builds `./ls/cmd/wasm` for `GOOS=js GOARCH=wasm` with
`-trimpath` and copies the shim from that checkout's selected Go toolchain.
Both artifacts are ignored: `dist/ballerina-ls.wasm` and `dist/wasm_exec.js`.
They must be built together. `npm run build` does **not** build the LS; esbuild
produces the browser CommonJS bundles `dist/web/extension.js`,
`dist/web/worker.js` (including the shim), and
`dist/web/test/suite/extensionTests.js`. Only `vscode` is externalized.

During ticket 134's parallel executor run, the matching prebuilt playground
artifacts are copied into `dist/` instead. Integration with the new Go host is a
subsequent control-center check.

## Tests and visual check

`npm test` runs VS Code for the Web in Chromium through `@vscode/test-web` on
`test-data/`. The workspace provider keeps writes in memory, leaving the fixtures
unchanged on disk. Tests cover language identity, grammar registration, editor
comment/bracket commands, type-error diagnostics, unsaved correction, module
`function` snippet completion, `io:println` signature parameters, saved sibling
function discovery, and the startup deadline. Provider requests are retried to
allow asynchronous compilation, including the LS's incomplete completion result
when a request races an edit; production code adds no workaround.

To inspect syntax colors, run:

```sh
npx vscode-test-web --quality=stable --browserType=chromium --extensionDevelopmentPath=. test-data
```

Open `main.bal` and confirm that `public`/`function` and `"hello"` have different
colors under the default theme. The test verifies the grammar contribution;
VS Code's public extension API does not expose rendered token colors.

Required gates and runtime conventions are in `AGENTS.md`.
