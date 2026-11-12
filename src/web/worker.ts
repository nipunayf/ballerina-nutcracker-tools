import type { WorkspaceFile } from './workspaceFiles';

interface GoRuntime {
  importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}

declare const self: DedicatedWorkerGlobalScope & {
  Go: new () => GoRuntime;
  languageServerReady?: boolean;
  onLanguageServerReady?: () => void;
  updateLanguageServerFiles(files: WorkspaceFile[]): Promise<void>;
  startLanguageServer(callback: (message: string) => void): Promise<void>;
  sendLanguageServerMessage(message: string): Promise<void>;
};

interface StartMessage {
  type: 'start';
  wasm: Uint8Array<ArrayBuffer>;
  files: WorkspaceFile[];
  control: MessagePort;
}

let started = false;
let control: MessagePort | undefined;
let queue = Promise.resolve();

function fail(error: unknown): void {
  control?.postMessage({ type: 'error', message: String(error) });
}

async function start(message: StartMessage): Promise<void> {
  control = message.control;
  // wasm_exec.js is prepended to this bundle and defines Go on globalThis.
  const go = new self.Go();
  const { instance } = await WebAssembly.instantiate(
    message.wasm,
    go.importObject,
  );
  await new Promise<void>((resolve, reject) => {
    self.onLanguageServerReady = resolve;
    // Go's main stays alive for the lifetime of this worker. Never await run.
    void go.run(instance).then(
      () => {
        reject(new Error('Language server runtime exited'));
        fail('Language server runtime exited');
      },
      (error: unknown) => {
        reject(error);
        fail(error);
      },
    );
    if (self.languageServerReady) resolve();
  });
  await self.updateLanguageServerFiles(message.files);
  await self.startLanguageServer((text) =>
    self.postMessage(JSON.parse(text) as unknown),
  );
  control.onmessage = (event: MessageEvent<{ files: WorkspaceFile[] }>) => {
    void self
      .updateLanguageServerFiles(event.data.files)
      .then(() => control?.postMessage({ type: 'filesUpdated' }), fail);
  };
  control.postMessage({ type: 'ready' });
}

self.onmessage = (event: MessageEvent) => {
  if ((event.data as { type?: string }).type === 'start') {
    if (started) {
      fail('Language server already started');
      return;
    }
    started = true;
    queue = start(event.data as StartMessage).catch(fail);
  } else {
    // The browser LanguageClient sends JSON-RPC objects; the Go host owns framing.
    queue = queue
      .then(() => self.sendLanguageServerMessage(JSON.stringify(event.data)))
      .catch(fail);
  }
};
