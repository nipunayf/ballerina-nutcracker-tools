# Nutcracker

A browser-only Ballerina extension and loopback demonstration host. The language
server runs as Go WebAssembly in a worker; no server-side projects are exposed.

## Prerequisites and packaging

Use Node.js 22 or later, npm, and the Go toolchain selected by a compatible Go LS
checkout (the verified host is `ballerina-lang-go/playground-temp`). Downloading
VS Code Web and Chromium requires network access. VS Code is not built from source.

```sh
cd tools/init-extension
npm ci
LS_SOURCE_DIR=/absolute/path/to/playground-temp npm run package
```

This builds the LS and its matching Go shim, bundles the browser extension, checks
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
Sites are validated in staging and replaced only after success. Failed packaging
or assembly does not replace an existing working site. Use only trusted VS Code
builds and VSIX files. The host is for local demonstrations, not remote deployment
or guaranteed offline operation.

The Explorer opens the single browser-local folder `workspace`. Open `main.bal`
and Problems to see the sample type error. Correct `"wrong"` to `1` without saving
to clear it. At module level run **Trigger Suggest** for the `function` snippet.
After adding `import ballerina/io;`, type `io:println(` inside a function for
signature help. Save with the editor's Save command before reloading.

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
