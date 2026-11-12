# Nutcracker conventions

- This is a VS Code web extension. Runtime TypeScript must use browser and VS Code APIs only; no Node.js, child processes, or desktop entry point.
- Use strict TypeScript, small functions, and explicit types at worker boundaries.
- Work red-green in the Chromium extension tests in `src/web/test/suite/extensionTests.ts`.
- Keep `vscode-languageclient` pinned to 9.0.1; its browser constructor takes the worker last.
- Workspace reads and writes go through `vscode.workspace.fs`. Support one workspace folder only.
- Send saved-file snapshots before initialization and before watched-file notifications. Unsaved buffers travel over LSP.
- Preserve the copied TextMate grammar (`source.ballerina`). Do not reformat it.
- Never commit `dist/`, WASM binaries, `wasm_exec.js`, dependencies, or downloaded VS Code builds.

## Build and gates

Run `npm ci`. Set `LS_SOURCE_DIR` to the Go LS checkout and run `npm run build:ls` to create `dist/ballerina-ls.wasm` and its matching `dist/wasm_exec.js`.
`npm run build` bundles the extension and worker, not the LS.

Required gates:

- `npm run typecheck`
- `npm run lint`
- `npm run format:check`
- `npm run build`
- `npm test` (VS Code for the Web in Chromium, virtual workspace `test-data/`)

The test runner downloads VS Code and Chromium on first use. The syntax-color check also requires browser inspection; see `ARCHITECTURE.md`.
