import * as vscode from 'vscode';
import {
  containsUri,
  readWorkspaceFiles,
  relativePath,
} from './workspaceFiles';
import {
  BATCH_LIMIT,
  byteLength,
  OutputTail,
  record,
  reasons,
  RUNNER_VERSION,
  type RunSnapshot,
  type RunTarget,
} from './runnerProtocol';

export type RunState =
  | 'idle'
  | 'preparing'
  | 'initializing'
  | 'compiling'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'cancelled';
export interface SelectedTarget {
  target: RunTarget;
  root: vscode.Uri;
  scope: vscode.Uri;
}
export interface RunnerDependencies<T> {
  select(): Promise<T>;
  prepare(target: T, signal: AbortSignal): Promise<RunSnapshot>;
  confirm(): Promise<boolean>;
  wasm(): Promise<Uint8Array>;
  worker(): Worker;
  output: Pick<vscode.OutputChannel, 'append' | 'clear' | 'show'>;
  state?(state: RunState): void;
  notify?(kind: 'error' | 'warning', message: string): void;
  timeoutMs?: number;
}
interface ActiveRun {
  id: string;
  abort: AbortController;
  worker?: Worker;
  deadline?: ReturnType<typeof setTimeout>;
  snapshot?: RunSnapshot;
  sequence: number;
}

/** Production controller; dependencies are injectable without a second test-only runner. */
export class RunnerController<T> implements vscode.Disposable {
  state: RunState = 'idle';
  private active?: ActiveRun;
  private serial = Promise.resolve();
  private disposed = false;
  private generation = 0;
  private tail = new OutputTail();
  private renderTimer?: ReturnType<typeof setTimeout>;
  private warned = false;
  constructor(private readonly deps: RunnerDependencies<T>) {}

  run(): Promise<void> {
    const generation = this.generation;
    const next = this.serial.then(() => this.begin(generation));
    this.serial = next.catch(() => {});
    return next;
  }
  private transition(state: RunState): void {
    this.state = state;
    this.deps.state?.(state);
  }
  private notify(kind: 'error' | 'warning', message: string): void {
    if (this.deps.notify) this.deps.notify(kind, message);
    else if (kind === 'error') void vscode.window.showErrorMessage(message);
    else void vscode.window.showWarningMessage(message);
  }
  private current(run: ActiveRun): boolean {
    return !this.disposed && this.active === run;
  }
  private async begin(generation: number): Promise<void> {
    if (this.disposed || generation !== this.generation) return;
    let selected: T;
    try {
      selected = await this.deps.select();
    } catch (error) {
      // Invalid replacement targets must not cancel or overwrite the running program.
      if (!this.disposed && generation === this.generation)
        this.notify('error', `Ballerina Run: ${String(error)}`);
      return;
    }
    if (this.disposed || generation !== this.generation) return;
    if (this.active) {
      const previous = this.active;
      if (
        !(await this.deps.confirm()) ||
        this.disposed ||
        generation !== this.generation
      )
        return;
      if (this.active === previous)
        this.finish(previous, 'cancelled', 'Restart requested.');
    }
    const run: ActiveRun = {
      id: crypto.randomUUID(),
      sequence: 0,
      abort: new AbortController(),
    };
    this.active = run;
    this.tail = new OutputTail();
    this.warned = false;
    // Reset once per accepted run, after any replacement's final pending drain.
    this.deps.output.clear();
    this.transition('preparing');
    this.deps.output.show(true);
    this.render();
    void this.prepare(run, selected);
  }
  private async prepare(run: ActiveRun, selected: T): Promise<void> {
    try {
      const snapshot = await this.deps.prepare(selected, run.abort.signal);
      if (!this.current(run)) return;
      const wasm = await this.deps.wasm();
      if (!this.current(run)) return;
      run.snapshot = snapshot;
      this.transition('initializing');
      this.render();
      const worker = this.deps.worker();
      run.worker = worker;
      worker.onmessage = (event: MessageEvent<unknown>) =>
        this.message(run, event.data);
      worker.onerror = (event) => {
        event.preventDefault();
        this.finish(run, 'failed', `worker: ${event.message}`);
      };
      worker.onmessageerror = () =>
        this.finish(run, 'failed', 'worker: message could not be decoded');
      run.deadline = setTimeout(
        () => this.finish(run, 'failed', 'bootstrap: readiness timed out'),
        this.deps.timeoutMs ?? 30_000,
      );
      worker.postMessage(
        { type: 'bootstrap', runId: run.id, version: RUNNER_VERSION, wasm },
        [wasm.buffer],
      );
    } catch (error) {
      this.finish(run, 'failed', String(error));
    }
  }
  private message(run: ActiveRun, value: unknown): void {
    if (!this.current(run)) return;
    try {
      const data = record(value);
      if (typeof data.runId !== 'string')
        throw new Error('protocol: missing runId');
      if (data.runId !== run.id) return;
      if (data.type === 'ready') {
        if (data.version !== RUNNER_VERSION || this.state !== 'initializing')
          throw new Error('protocol: invalid readiness');
        clearTimeout(run.deadline);
        this.transition('compiling');
        run.worker!.postMessage({
          type: 'start',
          runId: run.id,
          version: RUNNER_VERSION,
          ...run.snapshot,
        });
        run.snapshot = undefined;
        this.render();
      } else if (data.type === 'output') {
        if (
          (this.state !== 'compiling' && this.state !== 'executing') ||
          data.sequence !== run.sequence + 1 ||
          (data.stream !== 'stdout' && data.stream !== 'stderr') ||
          typeof data.text !== 'string' ||
          byteLength(data.text) > BATCH_LIMIT ||
          !Number.isSafeInteger(data.droppedBytes) ||
          (data.droppedBytes as number) < 0
        )
          throw new Error('protocol: malformed output');
        run.sequence++;
        this.transition('executing');
        this.tail.push(data.stream, data.text);
        this.tail.droppedBytes += data.droppedBytes as number;
        if (this.tail.droppedBytes > 0 && !this.warned) {
          this.warned = true;
          this.notify('warning', 'Ballerina Run pending output was truncated.');
        }
        this.scheduleRender();
        run.worker!.postMessage({
          type: 'ack',
          runId: run.id,
          sequence: run.sequence,
        });
      } else if (data.type === 'terminal') {
        if (
          (data.status === 'completed' &&
            this.state !== 'compiling' &&
            this.state !== 'executing') ||
          typeof data.message !== 'string' ||
          (data.status !== 'completed' && data.status !== 'failed') ||
          (data.status === 'completed' &&
            (data.exitCode !== 0 || data.reason !== undefined)) ||
          (data.status === 'failed' && !reasons.includes(data.reason as string))
        )
          throw new Error('protocol: malformed terminal result');
        this.finish(
          run,
          data.status,
          `${data.reason ? `${String(data.reason)}: ` : ''}${data.message}`,
        );
      } else throw new Error('protocol: unknown message');
    } catch (error) {
      this.finish(run, 'failed', String(error));
    }
  }
  private finish(
    run: ActiveRun,
    state: 'failed' | 'completed' | 'cancelled',
    message: string,
  ): void {
    if (!this.current(run)) return;
    // Invalidate before terminating: obsolete callbacks can never affect a successor.
    this.active = undefined;
    run.abort.abort();
    clearTimeout(run.deadline);
    run.worker?.terminate();
    run.snapshot = undefined;
    this.transition(state);
    this.render();
    if (state === 'failed') this.notify('error', `Ballerina Run: ${message}`);
  }
  stop(): void {
    this.generation++;
    if (this.active)
      this.finish(
        this.active,
        'cancelled',
        'Stopped by user (worker terminated).',
      );
  }
  private scheduleRender(): void {
    this.renderTimer ??= setTimeout(() => this.render(), 50);
  }
  private render(): void {
    clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    // Drain only undelivered deltas. Native Output owns history and retention;
    // append returns void, not a persistence or model-update barrier.
    for (
      let part = this.tail.take(BATCH_LIMIT);
      part;
      part = this.tail.take(BATCH_LIMIT)
    )
      this.deps.output.append(part.text);
  }
  dispose(): void {
    this.stop();
    this.disposed = true;
    clearTimeout(this.renderTimer);
  }
}

export async function selectRunTarget(): Promise<SelectedTarget> {
  const folders = vscode.workspace.workspaceFolders;
  const document = vscode.window.activeTextEditor?.document;
  if (
    folders?.length !== 1 ||
    !document ||
    document.languageId !== 'ballerina' ||
    !containsUri(folders[0].uri, document.uri)
  )
    throw new Error('Select a Ballerina file inside the single workspace.');
  const root = folders[0].uri;
  let directory = vscode.Uri.joinPath(document.uri, '..');
  while (containsUri(root, directory)) {
    const entries = await vscode.workspace.fs.readDirectory(directory);
    if (
      entries.some(
        ([name, type]) =>
          name === 'Ballerina.toml' && type === vscode.FileType.File,
      )
    )
      return {
        root,
        scope: directory,
        target: {
          kind: 'package',
          entryPath: relativePath(root, directory) || '.',
        },
      };
    if (directory.path === root.path) break;
    directory = vscode.Uri.joinPath(directory, '..');
  }
  return {
    root,
    scope: document.uri,
    target: {
      kind: 'single-file',
      entryPath: relativePath(root, document.uri),
    },
  };
}

type SnapshotDocument = Pick<
  vscode.TextDocument,
  'uri' | 'version' | 'isDirty' | 'save'
>;
export interface SnapshotOperations {
  documents(): readonly SnapshotDocument[];
  read(
    selected: SelectedTarget,
    signal: AbortSignal,
  ): Promise<RunSnapshot['files']>;
}
async function readRunFiles(
  selected: SelectedTarget,
  signal: AbortSignal,
): Promise<RunSnapshot['files']> {
  return selected.target.kind === 'package'
    ? (await readWorkspaceFiles(selected.scope, true, signal)).map(
        ({ path, content }) => ({
          path: [relativePath(selected.root, selected.scope), path]
            .filter(Boolean)
            .join('/'),
          content,
        }),
      )
    : [
        {
          path: selected.target.entryPath,
          content: new TextDecoder('utf-8', { fatal: true }).decode(
            await vscode.workspace.fs.readFile(selected.scope),
          ),
        },
      ];
}
export async function prepareRunSnapshot(
  selected: SelectedTarget,
  signal: AbortSignal,
  operations: SnapshotOperations = {
    documents: () => vscode.workspace.textDocuments,
    read: readRunFiles,
  },
): Promise<RunSnapshot> {
  const inScope = (doc: SnapshotDocument): boolean =>
    selected.target.kind === 'package'
      ? containsUri(selected.scope, doc.uri)
      : doc.uri.toString() === selected.scope.toString();
  const documents = () => operations.documents().filter(inScope);
  for (const document of documents()) {
    signal.throwIfAborted();
    if (document.isDirty && !(await document.save()))
      throw new Error(`Save cancelled or failed: ${document.uri.path}`);
  }
  signal.throwIfAborted();
  if (documents().some((doc) => doc.isDirty))
    throw new Error('Save failed: project documents remain dirty.');
  const versions = new Map(
    documents().map((doc) => [doc.uri.toString(), doc.version]),
  );
  const files = await operations.read(selected, signal);
  signal.throwIfAborted();
  if (
    documents().some(
      (doc) =>
        doc.isDirty ||
        (versions.has(doc.uri.toString()) &&
          versions.get(doc.uri.toString()) !== doc.version),
    )
  )
    throw new Error(
      'Document changed while capturing the saved snapshot. Run again.',
    );
  return { target: selected.target, files };
}

export function registerRunner(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Ballerina Run');
  const controller = new RunnerController({
    select: selectRunTarget,
    prepare: prepareRunSnapshot,
    confirm: async () =>
      (await vscode.window.showWarningMessage(
        'A Ballerina program is active. Stop it and restart?',
        { modal: true },
        'Restart',
      )) === 'Restart',
    wasm: async () =>
      vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(context.extensionUri, 'dist/ballerina-runner.wasm'),
      ),
    worker: () =>
      new Worker(
        vscode.Uri.joinPath(
          context.extensionUri,
          'dist/web/runnerWorker.js',
        ).toString(true),
      ),
    output,
    state: (state) => {
      void vscode.commands.executeCommand(
        'setContext',
        'nutcracker.running',
        ['preparing', 'initializing', 'compiling', 'executing'].includes(state),
      );
    },
  });
  context.subscriptions.push(
    output,
    controller,
    vscode.commands.registerCommand('nutcracker.run', () => controller.run()),
    vscode.commands.registerCommand('nutcracker.stop', () => controller.stop()),
  );
}
