import * as vscode from 'vscode';
import { LanguageClient } from 'vscode-languageclient/browser';
import { registerRunner } from './runner';
import {
  readWorkspaceFiles,
  uriConverters,
  type WorkspaceFile,
} from './workspaceFiles';

const START_TIMEOUT_MS = 30_000;
let client: LanguageClient | undefined;
let worker: Worker | undefined;
let control: MessagePort | undefined;

interface ControlReply {
  type: string;
  message?: string;
}

function waitForControl(
  port: MessagePort,
  expected: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () =>
        finish(new Error(`Ballerina language server ${expected} timed out`)),
      timeoutMs,
    );
    function finish(error?: Error): void {
      clearTimeout(timer);
      port.removeEventListener('message', onMessage);
      if (error) reject(error);
      else resolve();
    }
    function onMessage(event: MessageEvent<ControlReply>): void {
      if (event.data.type === expected) finish();
      else if (event.data.type === 'error')
        finish(new Error(event.data.message));
    }
    port.addEventListener('message', onMessage);
    port.start();
  });
}

/** The injectable reporter and deadline also exercise a worker that never becomes ready. */
export async function startWorker(
  target: Worker,
  wasm: Uint8Array,
  files: WorkspaceFile[],
  timeoutMs = START_TIMEOUT_MS,
  reportError: (message: string) => void = (message) => {
    void vscode.window.showErrorMessage(message);
  },
): Promise<MessagePort> {
  const channel = new MessageChannel();
  try {
    const ready = waitForControl(channel.port1, 'ready', timeoutMs);
    target.postMessage({ type: 'start', wasm, files, control: channel.port2 }, [
      channel.port2,
    ]);
    await ready;
    return channel.port1;
  } catch (error) {
    target.terminate();
    channel.port1.close();
    channel.port2.close();
    reportError(String(error));
    throw error;
  }
}

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  registerRunner(context);
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return;
  const converters = uriConverters(folder.uri);
  worker = new Worker(
    vscode.Uri.joinPath(context.extensionUri, 'dist/web/worker.js').toString(
      true,
    ),
  );
  const target = worker;
  const initialized = (async () => {
    const [wasm, files] = await Promise.all([
      vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(context.extensionUri, 'dist/ballerina-ls.wasm'),
      ),
      readWorkspaceFiles(folder.uri),
    ]);
    control = await startWorker(target, wasm, files);
    client = new LanguageClient(
      'nutcracker',
      'Ballerina',
      {
        documentSelector: [
          { language: 'ballerina', scheme: folder.uri.scheme },
        ],
        workspaceFolder: folder,
        diagnosticCollectionName: 'Ballerina',
        uriConverters: converters,
      },
      target,
    );
    await client.start();
  })();

  // Subscribe during initialization so a saved change cannot fall between the first
  // snapshot and watcher registration. Serialize replacement + notification pairs.
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(folder, '**/*.{bal,toml}'),
  );
  let updates = Promise.resolve();
  function changed(uri: vscode.Uri, type: number): void {
    updates = updates
      .then(async () => {
        await initialized;
        const files = await readWorkspaceFiles(folder!.uri);
        const updated = waitForControl(
          control!,
          'filesUpdated',
          START_TIMEOUT_MS,
        );
        control!.postMessage({ files });
        await updated;
        await client!.sendNotification('workspace/didChangeWatchedFiles', {
          changes: [{ uri: converters.code2Protocol(uri), type }],
        });
      })
      .catch((error: unknown) => {
        void vscode.window.showErrorMessage(
          `Ballerina workspace synchronization failed: ${String(error)}`,
        );
      });
  }
  context.subscriptions.push(
    watcher,
    watcher.onDidCreate((uri) => changed(uri, 1)),
    watcher.onDidChange((uri) => changed(uri, 2)),
    watcher.onDidDelete((uri) => changed(uri, 3)),
    {
      dispose: () => {
        control?.close();
        target.terminate();
      },
    },
  );
  try {
    await initialized;
  } catch (error) {
    target.terminate();
    // startWorker reports its own failures; also surface file-read/client errors.
    if (!String(error).includes('timed out')) {
      void vscode.window.showErrorMessage(
        `Unable to start Ballerina language server: ${String(error)}`,
      );
    }
  }
}

export async function deactivate(): Promise<void> {
  try {
    await client?.stop();
  } finally {
    control?.close();
    worker?.terminate();
    client = undefined;
    worker = undefined;
    control = undefined;
  }
}
