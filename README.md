# Nutcracker

A browser-only Ballerina extension and loopback demonstration host. The language
server runs as Go WebAssembly in a worker; no server-side projects are exposed.

## Prerequisites and packaging

Use Node.js 22 or later, npm, and the Go toolchain selected by a compatible Go LS
checkout with both WASM entrypoints (`ballerina-lang-go/ls-runner`).
The asset build uses Go 1.27.3 with `GOEXPERIMENT=greenteagc GOGC=1000`. Downloading
VS Code Web and Chromium requires network access. VS Code is not built from source.

```sh
cd tools/init-extension
npm ci
LS_SOURCE_DIR=/absolute/path/to/ls-runner npm run package
```

This builds the editor LS, runner WASM, and matching Go shim, bundles both browser
workers and the extension, checks
`vsce ls --no-dependencies`, packages with pinned vsce 3.7.1 for the web target,
and checks every entry in `dist/nutcracker.vsix`. The helper workspace extension
is built separately and is not included in that VSIX. No Marketplace publication
is performed. The supplied Apache-2.0 license and third-party attributions describe
the source assets; packaging success is not a grant of third-party rights.

## Launch

```sh
npm run launch -- --vsix dist/nutcracker.vsix --port 3000
# Or supply an existing extracted VS Code Web build:
npm run launch -- --vscode-build /path/to/vscode-web --vsix dist/nutcracker.vsix --port 3000 --base-path /vscode-web/
```

Open the printed `http://localhost:3000/` URL (including any selected prefix).
The launcher binds only to `127.0.0.1`. Port conflicts are errors; it never stops
another process. SIGINT/SIGTERM closes the server and removes temporary staging.
The default base is checksum-pinned VS Code Web 1.145.3; downloads are cached by
checksum in `.hosting/cache/`. Extension updates reuse that unchanged base.
Sites are validated in staging and replaced only after success. The pinned official
host receives a narrowly scoped Output reset correction only in that disposable
stage, after checking the upstream revision, original archive checksum, and both
workbench/extension-host bundle hashes. The cache and download remain unchanged.
`.nutcracker-host-derivative.json` records input/output hashes and provenance;
this is separate from packaged extension runtime-byte verification. Unknown custom
`--vscode-build` inputs remain explicitly unpatched (recorded in that manifest),
so the corrected Run-output reset guarantee does not apply to them. A build claiming
any verified-cache provenance but failing verification is rejected, not patched;
missing cache markers also fail closed. The source package metadata and LICENSE
must match their approved hashes, and the stage must preserve both unchanged.
Failed packaging or assembly does not replace an existing working site. Use only trusted VS Code
builds and VSIX files. The host is for local demonstrations, not remote deployment
or guaranteed offline operation. The corrected branded Microsoft host is limited
to local loopback testing: do not publish or deploy it. Source-built MIT terms do
not resolve permission to distribute a modified branded Microsoft download. Host
notices are retained. To roll back, stop the launcher and reassemble from an
untouched original using the pre-correction launcher; never edit the verified
cache. Re-running the current launcher on an official cache always reapplies the
verified correction.

The Explorer opens the single browser-local folder `workspace`. Open `main.bal`
and Problems to see the sample type error. Correct `"wrong"` to `1` without saving
to clear it. At module level run **Trigger Suggest** for the `function` snippet.
After adding `import ballerina/io;`, type `io:println(` inside a function for
signature help. Save with the editor's Save command before reloading.

## Run and Stop

Use **Ballerina: Run** from the Command Palette or the active Ballerina editor's
play button. The nearest owning `Ballerina.toml` selects the package (including
local modules); otherwise only the selected standalone file runs. The extension
saves dirty documents in that scope before capturing an immutable saved snapshot.
Cancelled/failed saves or edits racing capture prevent execution. Later editor
changes do not alter the running program.

**Ballerina Run** is a read-only Output channel containing only Ballerina's emitted
text, combining stdout and stderr in order without added labels, banners, or
whitespace. Each accepted Run clears old output once, before preparing its saved
snapshot, then appends only that run's new text without replay. Invalid targets and
declined restarts leave existing output unchanged; Stop, completion, and failure do
not clear it. Native retention and rotation belong to VS Code; no visible-size,
storage-size, or exact-tail guarantee is promised. Worker and host
pending queues each retain at most 1 MiB of UTF-8 text, with 64 KiB transfer batches.
Actual pending-output loss warns once per run outside the channel; exceeding 1 MiB
of history alone does not warn. Runner failures use error notifications, not added
output. Successful completion and Stop are silent.
Running again asks before terminating the active run. **Ballerina: Stop**
hard-terminates the independent execution worker; editor completion and diagnostics
remain available. There is no automatic execution timeout.

Supported programs have a no-argument default-module main and use computation,
local modules, embedded lang libraries, and console operations from `ballerina/io`.
Arguments, stdin, runtime filesystem access, external packages, networking,
listeners, services, subprocesses, configuration, and other io operations are
unsupported. Compilation/capability checks happen before initialization. A fresh
worker compiles each run without reusing the editor compiler state. This is not
graceful interpreter cancellation, a hard memory limit, or a complete security
sandbox. Run only trusted source.

## Browser storage

The helper restores files from IndexedDB before allowing reads and seeds only
missing `Ballerina.toml` and `main.bal` files. Saves resolve only after their
IndexedDB transaction completes. Unsaved edits are not persistent saves. A
browser profile, host, or port change can select different storage. Clearing or
evicting browser storage loses the workspace; there is no recovery guarantee.
Download/copy important contents elsewhere. No arbitrary local-folder access or
multi-folder workspaces are provided.

## Verification

```sh
npm run typecheck
npm run lint
npm run format:check
npm run build
npm test
npm run test:hosting:unit
npx playwright install chromium
npm run test:hosting
```

Package first. Browser hosting tests use the production launcher and packaged VSIX
at `/` and `/vscode-web/`, isolated profiles and ephemeral loopback ports. Set
`VSCODE_WEB_BUILD` to an extracted build to avoid a download and `NUTCRACKER_VSIX`
to override the package path. Tests exercise visible editor actions, not a probe
extension. Generated sites, caches, VSIX files, and browser artifacts are ignored.
