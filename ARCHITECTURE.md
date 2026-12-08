# Nutcracker

`ballerina.nutcracker` is a web-only VS Code extension. It contributes the
`ballerina` language (`.bal`), the production language configuration, and the
unchanged production TextMate grammar with scope `source.ballerina`. The grammar
comes from the Apache-2.0 Ballerina grammar project. There is no desktop `main`,
setting, Node.js runtime dependency, or child process. Run/Stop commands and
editor-title actions use an independent runner worker.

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
The three functions return promises. The editor LS supplies diagnostics, completion,
and signature help only; runner messages never enter its transport. Standard and language libraries are embedded in WASM.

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
LS_SOURCE_DIR=/absolute/path/to/ls-runner npm run build:ls
npm run build
npm test
```

`scripts/build-ls.sh` builds `./ls/cmd/wasm` and `./ls/cmd/runnerwasm` for
`GOOS=js GOARCH=wasm` with `-trimpath`, Go 1.27.3, and
`GOEXPERIMENT=greenteagc GOGC=1000`. It copies that toolchain's matching shim.
All three artifacts are ignored: `dist/ballerina-ls.wasm`,
`dist/ballerina-runner.wasm`, and `dist/wasm_exec.js`. They must be built together. `npm run build` does **not** build the LS; esbuild
produces the browser CommonJS bundles `dist/web/extension.js`,
`dist/web/worker.js` and `dist/web/runnerWorker.js` (each including the shim), and
`dist/web/test/suite/extensionTests.js`. Only `vscode` is externalized.

Both WASM binaries and worker bundles are required by the deny-all VSIX selection
and the hosting runtime inventory. Packaging compares every runtime byte with the
current build; serving tests check both WASM MIME types at root and subpath routes.

## Independent execution

`src/web/runner.ts` owns serialized Run/restart decisions, one active run including
preparation, the save barrier, version/dirtiness checks, bounded pending output,
and worker disposal. Its production dependencies (workers, saved snapshots,
confirmation, output sink, notifications, and save/read operations) are injectable for tests.
Containment compares URI scheme, authority and segment boundaries. Runner snapshots
exclude `.ballerina`, `target`, `build`, `.git`, and `repositories`. Package targets
name the owning directory; standalone snapshots contain exactly the selected file.
Stop invalidates pending selection/preparation and events before terminating a
worker, then records cancellation internally. Only one terminal result is accepted.
Disposal never stops the editor LanguageClient on a run's terminal path.

`src/web/runnerProtocol.ts` defines protocol version 1 and UTF-8 bounded pending queues.
`src/web/runnerWorker.ts` bootstraps a fresh Go runtime using transferred bytes,
registering `onBallerinaRunnerReady` before `go.run`. The host's 30-second deadline
applies only to readiness, not execution. After ready, the host sends exactly
`start {runId, version, target, files, type}` to `ballerinaRunnerStart` as JSON.
Acceptance returns null; rejection returns an error string. Go emits JSON logical
output and terminal events. The worker callback returns a Promise, and the Go bridge
awaits its settlement before interpreting further. Synchronous callback clients
remain supported by the bridge. Bootstrap, bridge, protocol and unexpected runtime
failures never imply successful execution.

The worker adds ordered sequences and drop accounting to output batches, caps each
batch at 64 KiB, and permits just one unacknowledged batch. A 1 MiB pending UTF-8
tail discards oldest producer output under pressure before posting. One shared
pending delivery checkpoint resolves only after retained text has actually been
posted (with explicit discard accounting), never merely after a flush timer is
scheduled. This lets worker flush/ack callbacks progress for even two short writes
before infinite computation, without relying on PAL byte/time thresholds. A failed
asynchronous post rejects the checkpoint and reports worker failure, never success.
Final output drains through acknowledgements before terminal delivery. The host
acknowledges accepted batches immediately, retaining a separate 1 MiB pending queue,
and drains new deltas with ordinary Output `append` calls at 50 ms and on terminal
paths. Each append is at most 64 KiB; drained text is removed, never replayed.
One channel is cleared exactly once per accepted new Run, before preparation.
Target-selection failures and declined restarts leave the current run and its
output unchanged. Accepted replacements first cancel and drain the old run's
pending text, then clear; obsolete callbacks cannot append to the new run.
Rendering, Stop, completion, failure, and disposal never clear the channel. It is
never recreated, and retained snapshots are never replayed. Output methods return
void, not persistence/model-update barriers.
Native retention and rotation belong to VS Code, with no application-enforced
visible cap or visible-size, storage-size, or exact-tail guarantee. Stdout/stderr identities remain
internal; the Output channel combines their text in event order without adding
prefixes, separators, progress/status messages, or whitespace. Printed text that
resembles runner labels is not sanitized. Terminal state and exit codes stay
internal. Failures use error notifications outside the Output channel; successful
completion and Stop do not notify. Actual pending-queue loss discards oldest
undelivered text at code-point boundaries and warns once per run through a separate
notification, never through inserted output text, and does not terminate execution.
Merely appending more than 1 MiB of history does not warn.

The Go service uses independent compiler/runtime environments and embedded-only
repositories. It rejects unsupported syntax, dependencies, io operations and
entrypoints before initializing modules. Stop is hard worker termination, not
graceful interpreter cancellation or listener cleanup. No runtime-memory ceiling
or complete security sandbox is claimed.

## Local host correction and assembly boundary

`scripts/launch.mjs` reserves a loopback port, checks available staging space, copies
an immutable base into a disposable stage, and invokes
`scripts/vscode-output-reset.mjs` before the final atomic site replacement. A failed
hash check, transform, or cancellation leaves the prior site in place and removes
the stage. No cache, original archive, approved source reference, or extension
runtime bytes are changed by the host correction.

The default launcher requires the exact pinned official VS Code Web 1.145.3 archive
and revision from `config/vscode-web.json`. Assembly rehashes the original archive
and both input JavaScript bundles. The workbench transformer additionally requires
unique anchors; an unknown or already corrected official input fails closed.
Independent custom hosts are explicitly unpatched, not treated as compatible
official builds. Any verified-cache marker (including an unknown revision) or
`extracted/vscode-web` cache layout requires official verification; a missing or
invalid marker must not fall back to a custom host. The original package metadata
and LICENSE additionally require exact approved hashes and unchanged staged bytes.

The staged `.nutcracker-host-derivative.json` records the upstream source revision,
archive URL/checksum, original and derivative bundle hashes, correction-script
hashes, and unchanged package metadata/LICENSE hashes. Schema version 1 uses
`status: corrected|unpatched-custom`, `source: {version, revision}|null`,
`archive: {url, sha256}|null`, and `bundles[path]: {inputSha256, outputSha256}`.
Corrected hosts also include `sourceFiles`, `notices.LICENSE`, and
`transform: {assemblySha256, runtimeSha256}`. `restriction` records the local-only
boundary. The manifest is served at the selected base path plus
`.nutcracker-host-derivative.json`; consumers must hash the actual served bundle
bytes against `outputSha256`. It is not evidence of VSIX runtime-byte verification,
which remains a separate packaging gate. The extension-host bundle
is verified but not modified. Existing notices and atomic replacement/rollback
behavior are retained. Reassembly always begins from original inputs; there is no
in-place cache patch or attempt to patch an unknown minified host.

The host correction is restricted to local loopback testing. Do not deploy or
publish the modified branded Microsoft download under this ticket. MIT terms for
source-built VS Code do not establish distribution rights for that download.

## Tests and visual check

`npm test` runs VS Code for the Web in Chromium through `@vscode/test-web` on
`test-data/`. The workspace provider keeps writes in memory, leaving the fixtures
unchanged on disk. Tests cover language identity, grammar registration, editor
comment/bracket commands, type-error diagnostics, unsaved correction, module
`function` snippet completion, `io:println` signature parameters, saved sibling
function discovery, and the startup deadline. Runner tests use the production
controller and worker with both injected failures and real WASM: standalone and
local-module packages, saved snapshots, compile/runtime/capability failures,
restart/Stop and stale events, exact interleaved/fragmented/empty output and missing
final newlines, failure notifications and once-per-run truncation warnings,
UTF-8 pending-queue bounds, append-only current-run history beyond 1 MiB, bounded in-flight producer batches,
final-tail accounting, sustained output, and LS completion/diagnostics during an
infinite run. Output-progress regressions require two short writes before a tight
loop, including after confirmed restart; mock bridge tests hold acknowledgements,
verify one shared pending checkpoint, and inject asynchronous post failures. Hosting tests operate visible packaged Run/Stop/restart/save-failure
and editor actions at `/` and `/vscode-web/`. They copy from the visible read-only
Output editor (with clipboard sentinel and focus checks) to assert exact raw
current-run text, including known multi-batch output beyond 1 MiB and new runs
replacing old output without snapshot replay. Controller tests count one clear per
accepted Run, check empty output before preparation, pending-tail drain before a
replacement clear, and no clear on invalid targets, declined restarts, rendering,
terminal callbacks, or Stop. Failure notifications stay outside it; controller
tests verify actual pending-loss warnings. Lifecycle assertions use controller state or Run/Stop actions, not
synthetic output markers. Provider requests are retried to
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
