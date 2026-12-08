import * as vscode from 'vscode';
import { startWorker } from '../../extension';
import { containsUri, readWorkspaceFiles } from '../../workspaceFiles';
import {
  RunnerController,
  prepareRunSnapshot,
  selectRunTarget,
  type RunnerDependencies,
} from '../../runner';
import {
  OUTPUT_LIMIT,
  OutputTail,
  byteLength,
  type RunSnapshot,
} from '../../runnerProtocol';

const snapshot: RunSnapshot = {
  target: { kind: 'single-file', entryPath: 'main.bal' },
  files: [{ path: 'main.bal', content: 'public function main() {}' }],
};
class FakeRunnerWorker {
  onmessage?: (event: MessageEvent<unknown>) => void;
  onerror?: (event: ErrorEvent) => void;
  onmessageerror?: () => void;
  messages: Record<string, unknown>[] = [];
  terminated = false;
  postMessage(message: Record<string, unknown>): void {
    this.messages.push(message);
  }
  terminate(): void {
    this.terminated = true;
  }
  emit(message: Record<string, unknown>): void {
    this.onmessage?.({
      data: { runId: this.messages[0]?.runId, ...message },
    } as MessageEvent<unknown>);
  }
}
function controllerHarness(
  overrides: Partial<RunnerDependencies<number>> = {},
) {
  const workers: FakeRunnerWorker[] = [];
  let text = '';
  let clears = 0;
  const appends: string[] = [];
  const outputEvents: string[] = [];
  const notifications: { kind: 'error' | 'warning'; message: string }[] = [];
  const dependencies = {
    select: async () => 1,
    prepare: async () => snapshot,
    confirm: async () => true,
    wasm: async () => new Uint8Array(),
    worker: () => {
      const worker = new FakeRunnerWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    },
    output: {
      append(value: string) {
        appends.push(value);
        outputEvents.push(`append:${value}`);
        text += value;
      },
      clear() {
        clears++;
        outputEvents.push('clear');
        text = '';
      },
      show() {},
    },
    notify(kind: 'error' | 'warning', message: string) {
      notifications.push({ kind, message });
    },
    ...overrides,
  };
  const controller = new RunnerController(dependencies);
  return {
    controller,
    workers,
    notifications,
    appends,
    outputEvents,
    clears: () => clears,
    text: () => text,
  };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function eventually(
  check: () => boolean | Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (
      await Promise.race([
        check(),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 1000),
        ),
      ])
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(message);
}

async function replace(editor: vscode.TextEditor, text: string): Promise<void> {
  await editor.edit((edit) =>
    edit.replace(new vscode.Range(0, 0, editor.document.lineCount, 0), text),
  );
}

export async function run(): Promise<void> {
  const failures: string[] = [];
  async function test(name: string, body: () => Promise<void>): Promise<void> {
    try {
      await body();
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push(`${name}: ${String(error)}`);
      console.error(`FAIL ${failures.at(-1)}`);
    }
  }
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert(folder, 'one workspace folder is open');
  const document = await vscode.workspace.openTextDocument(
    vscode.Uri.joinPath(folder.uri, 'main.bal'),
  );
  const editor = await vscode.window.showTextDocument(document);
  const extension = vscode.extensions.getExtension('ballerina.nutcracker');
  assert(extension, 'Nutcracker is installed');
  await extension.activate();

  await test('language mode', async () => {
    assert(
      document.languageId === 'ballerina',
      `language mode: ${document.languageId}`,
    );
  });
  await test('grammar contribution (inspect colors in browser)', async () => {
    const grammars = extension.packageJSON.contributes.grammars as {
      language: string;
      scopeName: string;
      path: string;
    }[];
    const grammar = grammars.find((item) => item.language === 'ballerina');
    assert(
      grammar?.scopeName === 'source.ballerina',
      'Ballerina grammar contribution is registered',
    );
    const bytes = await vscode.workspace.fs.readFile(
      vscode.Uri.joinPath(extension.extensionUri, grammar.path),
    );
    const text = new TextDecoder().decode(bytes);
    assert(
      text.includes('keyword') && text.includes('string'),
      'grammar includes keywords and strings',
    );
  });
  await test('auto-closing brace', async () => {
    await replace(editor, '');
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    await vscode.commands.executeCommand('type', { text: '{' });
    assert(
      document.getText() === '{}',
      `auto-closing brace: ${document.getText()}`,
    );
  });
  await test('line comment', async () => {
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    await vscode.commands.executeCommand('editor.action.commentLine');
    assert(
      document.lineAt(0).text.startsWith('//'),
      'Toggle Line Comment inserts //',
    );
  });

  const errors = () =>
    vscode.languages
      .getDiagnostics(document.uri)
      .filter(
        (diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error,
      );
  await test('type error on open, mapped to workspace URI', async () => {
    // Save, close, and reopen so this exercises didOpen, not only didChange.
    await replace(
      editor,
      'public function main() {\n    int number = "wrong";\n    number = number + 1;\n}\n',
    );
    await document.save();
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await vscode.window.showTextDocument(
      await vscode.workspace.openTextDocument(document.uri),
    );
    await eventually(
      () =>
        errors().some((diagnostic) =>
          diagnostic.message.includes('incompatible type'),
        ),
      'type error diagnostics did not arrive at the workspace URI',
    );
  });
  await test('unsaved correction clears type error', async () => {
    assert(errors().length > 0, 'type error must be present before correction');
    const active = vscode.window.activeTextEditor!;
    await replace(
      active,
      'public function main() {\n    int number = 1;\n    number = number + 1;\n}\n',
    );
    assert(active.document.isDirty, 'correction remains unsaved');
    await eventually(
      () => errors().length === 0,
      'type error was not cleared by didChange',
    );
  });
  await test('module completion includes function snippet', async () => {
    const active = vscode.window.activeTextEditor!;
    await replace(active, '\n');
    await eventually(async () => {
      const list = await vscode.commands.executeCommand<vscode.CompletionList>(
        'vscode.executeCompletionItemProvider',
        document.uri,
        new vscode.Position(0, 0),
      );
      return (
        list?.items.some(
          (item) =>
            (typeof item.label === 'string' ? item.label : item.label.label) ===
              'function' && item.insertText instanceof vscode.SnippetString,
        ) ?? false
      );
    }, 'function snippet was not supplied');
  });
  await test('io:println signature parameters', async () => {
    const active = vscode.window.activeTextEditor!;
    await replace(
      active,
      'import ballerina/io;\npublic function main() {\n    io:println\n}\n',
    );
    active.selection = new vscode.Selection(2, 14, 2, 14);
    await vscode.commands.executeCommand('type', { text: '(' });
    await eventually(async () => {
      const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
        'vscode.executeSignatureHelpProvider',
        document.uri,
        new vscode.Position(2, 15),
        '(',
      );
      return (
        help?.signatures.some(
          (signature) =>
            signature.label.includes('println') &&
            (signature.parameters?.length ?? 0) > 0,
        ) ?? false
      );
    }, 'io:println signature parameters were not supplied');
  });
  await test('saved second file resolves undefined function', async () => {
    const active = vscode.window.activeTextEditor!;
    await replace(active, 'public function main() {\n    helper();\n}\n');
    await active.document.save();
    await eventually(
      () =>
        errors().some((diagnostic) =>
          /(undefined function|unknown symbol).*helper/i.test(
            diagnostic.message,
          ),
        ),
      'undefined-function error did not arrive',
    );
    const helper = vscode.Uri.joinPath(folder.uri, 'helper.bal');
    try {
      await vscode.workspace.fs.writeFile(
        helper,
        new TextEncoder().encode('function helper() {}\n'),
      );
      await eventually(
        () => errors().length === 0,
        'saved second file did not clear undefined-function error',
      );
    } finally {
      await vscode.workspace.fs.delete(helper);
    }
  });
  await test('start timeout reports an error and terminates worker', async () => {
    let terminated = false;
    let reported = '';
    const silentWorker = Object.assign(new EventTarget(), {
      postMessage() {},
      terminate() {
        terminated = true;
      },
    }) as unknown as Worker;
    let rejected = false;
    try {
      await startWorker(silentWorker, new Uint8Array(), [], 30, (message) => {
        reported = message;
      });
    } catch {
      rejected = true;
    }
    assert(
      rejected && terminated && reported.includes('timed out'),
      'a start that never becomes ready must time out, terminate, and report to the user',
    );
  });
  await test('Run and Stop commands are registered', async () => {
    const commands = await vscode.commands.getCommands(true);
    assert(commands.includes('nutcracker.run'), 'Run command is missing');
    assert(commands.includes('nutcracker.stop'), 'Stop command is missing');
  });
  await test('replacement Run confirms and cancels during pending preparation', async () => {
    let confirmed = false;
    let release!: (value: RunSnapshot) => void;
    const h = controllerHarness({
      prepare: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
      confirm: async () => {
        confirmed = true;
        return true;
      },
    });
    try {
      void h.controller.run();
      await tick();
      void h.controller.run();
      await tick();
      assert(
        confirmed,
        'replacement must confirm while the first save is pending',
      );
      h.controller.stop();
      release(snapshot);
      await tick();
      assert(
        h.workers.length === 0,
        'Stop must invalidate pending preparation',
      );
    } finally {
      h.controller.dispose();
      release?.(snapshot);
    }
  });
  await test('accepted Run clears once before preparation; invalid targets and declined restarts retain output', async () => {
    let valid = true,
      accept = false,
      hold = false,
      failSave = false;
    let release: ((value: RunSnapshot) => void) | undefined;
    const preparationText: string[] = [];
    const h = controllerHarness({
      select: async () => {
        if (!valid) throw new Error('invalid target');
        return 1;
      },
      confirm: async () => accept,
      prepare: async () => {
        preparationText.push(h.text());
        if (failSave) throw new Error('save cancelled');
        if (hold)
          return new Promise((resolve) => {
            release = resolve;
          });
        return snapshot;
      },
    });
    try {
      await h.controller.run();
      await tick();
      assert(
        h.clears() === 1 && preparationText[0] === '',
        'first accepted Run clears exactly once before preparation',
      );
      const first = h.workers[0];
      first.emit({ type: 'ready', version: 1 });
      first.emit({
        type: 'output',
        sequence: 1,
        stream: 'stdout',
        text: 'first',
        droppedBytes: 0,
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert(
        h.text() === 'first' && h.clears() === 1,
        'rendering must not clear',
      );

      valid = false;
      await h.controller.run();
      assert(
        h.text() === 'first' &&
          h.clears() === 1 &&
          !first.terminated &&
          h.controller.state === 'executing',
        'invalid replacement keeps the run and output',
      );
      valid = true;
      await h.controller.run();
      assert(
        h.text() === 'first' &&
          h.clears() === 1 &&
          !first.terminated &&
          preparationText.length === 1,
        'declined restart neither clears nor prepares',
      );

      first.emit({
        type: 'output',
        sequence: 2,
        stream: 'stderr',
        text: ' pending',
        droppedBytes: 0,
      });
      accept = hold = true;
      await h.controller.run();
      assert(
        first.terminated &&
          h.clears() === 2 &&
          h.text() === '' &&
          String(h.controller.state) === 'preparing',
        'accepted replacement clears before pending preparation',
      );
      assert(
        JSON.stringify(h.outputEvents) ===
          JSON.stringify(['clear', 'append:first', 'append: pending', 'clear']),
        'old pending output drains before the replacement clear',
      );
      first.emit({
        type: 'output',
        sequence: 3,
        stream: 'stdout',
        text: 'obsolete',
        droppedBytes: 0,
      });
      first.emit({
        type: 'terminal',
        status: 'completed',
        message: 'late',
        exitCode: 0,
      });
      assert(
        h.text() === '' && h.clears() === 2,
        'obsolete events cannot append or clear after replacement',
      );
      release!(snapshot);
      await tick();
      const second = h.workers[1];
      second.emit({ type: 'ready', version: 1 });
      second.emit({
        type: 'output',
        sequence: 1,
        stream: 'stdout',
        text: 'new',
        droppedBytes: 0,
      });
      second.emit({
        type: 'terminal',
        status: 'completed',
        message: 'done',
        exitCode: 0,
      });
      second.emit({
        type: 'terminal',
        status: 'completed',
        message: 'duplicate',
        exitCode: 0,
      });
      h.controller.stop();
      assert(
        h.text() === 'new' && h.clears() === 2,
        'completion, duplicate terminals and Stop retain new output without extra clears',
      );

      // Selection failure after completion must also retain the last output.
      valid = false;
      await h.controller.run();
      assert(
        h.text() === 'new' && h.clears() === 2,
        'invalid target retains completed output',
      );
      valid = true;
      failSave = true;
      await h.controller.run();
      await tick();
      assert(
        h.text() === '' &&
          h.clears() === 3 &&
          String(h.controller.state) === 'failed',
        'accepted Run clears before a failed save, not again on failure',
      );
      failSave = false;
      await h.controller.run();
      h.controller.stop();
      release!(snapshot);
      await tick();
      assert(
        h.clears() === 4 && h.text() === '' && h.workers.length === 2,
        'Stop during preparation never clears again or starts a late worker',
      );
      assert(
        preparationText.every((text) => text === ''),
        'every preparation starts with empty output',
      );
      h.controller.dispose();
      assert(h.clears() === 4, 'disposal must not clear');
    } finally {
      h.controller.dispose();
      release?.(snapshot);
    }
  });
  await test('premature worker success cannot complete initialization', async () => {
    const h = controllerHarness();
    try {
      await h.controller.run();
      await tick();
      h.workers[0].emit({
        type: 'terminal',
        status: 'completed',
        message: 'done',
        exitCode: 0,
      });
      assert(
        h.controller.state === 'failed',
        'terminal before readiness must be a protocol failure',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('raw output preserves fragments, interleaved streams, printed labels and missing newline', async () => {
    let release!: (value: RunSnapshot) => void;
    const h = controllerHarness({
      prepare: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    });
    try {
      await h.controller.run();
      await tick();
      assert(
        h.controller.state === 'preparing' && h.text() === '',
        'preparation must leave output empty',
      );
      release(snapshot);
      await tick();
      assert(
        String(h.controller.state) === 'initializing' && h.text() === '',
        'initialization adds no text',
      );
      const worker = h.workers[0];
      worker.emit({ type: 'ready', version: 1 });
      assert(h.text() === '', 'compilation adds no text');
      const parts = [
        { stream: 'stdout', text: 'hel' },
        { stream: 'stderr', text: 'lo' },
        { stream: 'stdout', text: '' },
        { stream: 'stderr', text: '\n' },
        { stream: 'stdout', text: '[stdout] [completed: done]\n' },
        { stream: 'stderr', text: '[Output truncated] tail' },
      ];
      parts.forEach((part, n) =>
        worker.emit({
          type: 'output',
          sequence: n + 1,
          ...part,
          droppedBytes: 0,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      const expected = parts.map((part) => part.text).join('');
      assert(
        h.text() === expected,
        `raw output differs: ${JSON.stringify(h.text())}`,
      );
      worker.emit({
        type: 'terminal',
        status: 'completed',
        message: 'execution completed',
        exitCode: 0,
      });
      assert(
        String(h.controller.state) === 'completed' && h.text() === expected,
        'completion must not add text or a final newline',
      );
      assert(
        h.notifications.length === 0,
        'successful execution is silent outside the program output',
      );
    } finally {
      h.controller.dispose();
      release?.(snapshot);
    }
  });
  await test('empty completion and Stop never manufacture output or notifications', async () => {
    const h = controllerHarness();
    try {
      await h.controller.run();
      await tick();
      h.workers[0].emit({ type: 'ready', version: 1 });
      h.workers[0].emit({
        type: 'terminal',
        status: 'completed',
        message: 'execution completed',
        exitCode: 0,
      });
      assert(
        h.controller.state === 'completed' && h.text() === '',
        'empty programs must leave output empty',
      );
      await h.controller.run();
      await tick();
      h.workers[1].emit({ type: 'ready', version: 1 });
      h.workers[1].emit({
        type: 'output',
        sequence: 1,
        stream: 'stderr',
        text: 'no newline',
        droppedBytes: 0,
      });
      h.controller.stop();
      assert(
        String(h.controller.state) === 'cancelled' && h.text() === 'no newline',
        'Stop flushes retained text without appending cancellation',
      );
      assert(
        h.notifications.length === 0,
        'completion and Stop must not announce themselves',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('controller lifecycle: decline, accepted restart, stale output, one terminal', async () => {
    let accept = false;
    const h = controllerHarness({ confirm: async () => accept });
    try {
      await h.controller.run();
      await tick();
      const first = h.workers[0];
      first.emit({ type: 'ready', version: 1 });
      assert(first.messages[1]?.type === 'start', 'ready starts compilation');
      assert(
        JSON.stringify(first.messages[1]).includes('"files"'),
        'snapshot is sent',
      );
      await h.controller.run();
      assert(
        h.workers.length === 1 && !first.terminated,
        'decline leaves the active worker unchanged',
      );
      accept = true;
      await h.controller.run();
      await tick();
      assert(
        first.terminated && Number(h.workers.length) === 2,
        'accept terminates and replaces the worker',
      );
      const second = h.workers[1];
      first.emit({
        type: 'output',
        sequence: 1,
        stream: 'stdout',
        text: 'obsolete',
        droppedBytes: 0,
      });
      second.emit({ type: 'ready', version: 1 });
      second.emit({
        type: 'output',
        sequence: 1,
        stream: 'stdout',
        text: 'hello',
        droppedBytes: 0,
      });
      second.emit({
        type: 'output',
        sequence: 2,
        stream: 'stderr',
        text: 'problem',
        droppedBytes: 0,
      });
      second.emit({
        type: 'terminal',
        status: 'completed',
        message: 'done',
        exitCode: 0,
      });
      second.emit({
        type: 'terminal',
        status: 'failed',
        reason: 'worker',
        message: 'late',
      });
      assert(
        h.controller.state === 'completed' && second.terminated,
        'exactly one terminal result',
      );
      assert(
        h.text() === 'helloproblem' && h.notifications.length === 0,
        'stream order and stale-event filtering',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('save rejection, bootstrap deadline and worker failures never report success', async () => {
    for (const message of [
      'Save cancelled',
      'Save failed',
      'Save exception',
      'Document changed while capturing snapshot',
    ]) {
      const h = controllerHarness({
        prepare: async () => {
          throw new Error(message);
        },
      });
      await h.controller.run();
      await tick();
      assert(
        h.controller.state === 'failed' &&
          h.workers.length === 0 &&
          h.text() === '' &&
          h.notifications.some(
            (item) => item.kind === 'error' && item.message.includes(message),
          ),
        message,
      );
      h.controller.dispose();
    }
    const h = controllerHarness({ timeoutMs: 15 });
    await h.controller.run();
    await tick();
    await tick();
    assert(
      h.controller.state === 'failed' &&
        h.text() === '' &&
        h.notifications.some(
          (item) => item.kind === 'error' && item.message.includes('timed out'),
        ) &&
        h.workers[0].terminated,
      'readiness timeout',
    );
    h.controller.dispose();
    for (const failure of [
      'error',
      'messageerror',
      'version',
      'malformed',
      'nonzero',
    ]) {
      const item = controllerHarness();
      await item.controller.run();
      await tick();
      const w = item.workers[0];
      if (failure === 'error')
        w.onerror?.({ message: 'crash', preventDefault() {} } as ErrorEvent);
      else if (failure === 'messageerror') w.onmessageerror?.();
      else if (failure === 'version') w.emit({ type: 'ready', version: 2 });
      else {
        w.emit({ type: 'ready', version: 1 });
        if (failure === 'malformed')
          w.emit({
            type: 'output',
            sequence: 7,
            stream: 'stdout',
            text: 'bad',
            droppedBytes: 0,
          });
        else
          w.emit({
            type: 'terminal',
            status: 'completed',
            message: 'done',
            exitCode: 1,
          });
      }
      assert(
        item.controller.state === 'failed' &&
          w.terminated &&
          item.text() === '' &&
          item.notifications.length === 1 &&
          item.notifications[0].kind === 'error',
        `failure: ${failure}`,
      );
      item.controller.dispose();
    }
  });
  await test('failure notifications leave printed output unchanged and terminal reporting occurs once', async () => {
    const h = controllerHarness();
    try {
      await h.controller.run();
      await tick();
      const worker = h.workers[0];
      worker.emit({ type: 'ready', version: 1 });
      worker.emit({
        type: 'output',
        sequence: 1,
        stream: 'stderr',
        text: '[failed: printed by program]',
        droppedBytes: 0,
      });
      worker.emit({
        type: 'terminal',
        status: 'failed',
        reason: 'runtime',
        message: 'boom',
        exitCode: 1,
      });
      worker.emit({
        type: 'terminal',
        status: 'failed',
        reason: 'runtime',
        message: 'late',
        exitCode: 1,
      });
      assert(
        h.controller.state === 'failed' &&
          h.text() === '[failed: printed by program]',
        'runner failure must not change program output',
      );
      assert(
        h.notifications.length === 1 &&
          h.notifications[0].kind === 'error' &&
          h.notifications[0].message.includes('runtime: boom'),
        'runtime reason must reach the production notification path exactly once',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('each run appends beyond 1 MiB without replay or warnings and clears prior output once', async () => {
    const h = controllerHarness();
    let allAppended = '';
    try {
      for (let run = 0; run < 2; run++) {
        let expected = '';
        await h.controller.run();
        await tick();
        assert(
          h.text() === '' && h.clears() === run + 1,
          'accepted reruns reset output once before starting',
        );
        const worker = h.workers[run];
        worker.emit({ type: 'ready', version: 1 });
        for (let n = 1; n <= 20; n++) {
          const text = `${run}:${n}:` + '😀'.repeat(16000);
          expected += text;
          allAppended += text;
          worker.emit({
            type: 'output',
            sequence: n,
            stream: n % 2 ? 'stdout' : 'stderr',
            text,
            droppedBytes: 0,
          });
          // Allow each delta to drain: total history is not a pending queue.
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        worker.emit({
          type: 'terminal',
          status: 'completed',
          message: 'done',
          exitCode: 0,
        });
        worker.emit({
          type: 'terminal',
          status: 'completed',
          message: 'duplicate',
          exitCode: 0,
        });
        h.controller.stop();
        assert(
          h.appends.join('') === allAppended &&
            h.text() === expected &&
            h.clears() === run + 1,
          'append only current-run deltas; timers, terminal callbacks and Stop never clear or replay',
        );
      }
      assert(
        byteLength(h.text()) > OUTPUT_LIMIT && h.notifications.length === 0,
        'history beyond 1 MiB must not truncate or warn',
      );
      assert(
        h.appends.every(
          (text) => byteLength(text) > 0 && byteLength(text) <= 65536,
        ),
        'host appends only nonempty deltas of at most 64 KiB',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('UTF-8 pending queues are bounded and preserve recent stream order', async () => {
    const tail = new OutputTail(7);
    tail.push('stdout', 'A😀');
    tail.push('stderr', 'éZ');
    assert(
      tail.bytes <= 7 && tail.droppedBytes === 1 && tail.parts[0].text === '😀',
      'eviction preserves code points',
    );
    const h = controllerHarness();
    try {
      await h.controller.run();
      await tick();
      h.workers[0].emit({ type: 'ready', version: 1 });
      for (let n = 1; n <= 22; n++)
        h.workers[0].emit({
          type: 'output',
          sequence: n,
          stream: n % 2 ? 'stdout' : 'stderr',
          text: '😀'.repeat(16384),
          droppedBytes: n === 1 ? 5 : 0,
        });
      h.workers[0].emit({
        type: 'terminal',
        status: 'completed',
        message: 'done',
        exitCode: 0,
      });
      assert(
        h.text() === '😀'.repeat(OUTPUT_LIMIT / 4) &&
          byteLength(h.text()) === OUTPUT_LIMIT,
        'an undrained host queue must discard only its oldest pending UTF-8 text',
      );
      assert(
        h.workers[0].messages.filter((message) => message.type === 'ack')
          .length === 22,
        'every accepted batch is acknowledged',
      );
      assert(
        h.notifications.length === 1 &&
          h.notifications[0].kind === 'warning' &&
          h.notifications[0].message.includes('truncated'),
        'multiple evictions and producer drops must warn exactly once outside output',
      );
      await h.controller.run();
      await tick();
      h.workers[1].emit({ type: 'ready', version: 1 });
      for (let n = 1; n <= 2; n++)
        h.workers[1].emit({
          type: 'output',
          sequence: n,
          stream: 'stdout',
          text: 'tail',
          droppedBytes: 10,
        });
      h.controller.stop();
      assert(
        Number(h.notifications.length) === 2 &&
          h.notifications[1].kind === 'warning' &&
          h.text() === 'tailtail',
        'producer-only truncation warns once again for the next run; Stop adds no text',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('Run saves the dirty selected package before snapshot capture', async () => {
    const active = await vscode.window.showTextDocument(document);
    await replace(
      active,
      'import ballerina/io;\npublic function main() { io:println("latest saved"); }\n',
    );
    assert(active.document.isDirty, 'test starts dirty');
    const selected = await selectRunTarget();
    const saved = await prepareRunSnapshot(
      selected,
      new AbortController().signal,
    );
    assert(
      !active.document.isDirty &&
        saved.files.some((file) => file.content.includes('latest saved')),
      'save barrier captures latest saved content',
    );
    assert(
      saved.target.kind === 'package' && saved.target.entryPath === '.',
      'owning package is selected',
    );
  });
  const runnerWasm = () =>
    vscode.workspace.fs.readFile(
      vscode.Uri.joinPath(extension.extensionUri, 'dist/ballerina-runner.wasm'),
    );
  const realWorker = () =>
    new Worker(
      vscode.Uri.joinPath(
        extension.extensionUri,
        'dist/web/runnerWorker.js',
      ).toString(true),
    );
  const real = (saved: RunSnapshot) =>
    controllerHarness({
      prepare: async () => saved,
      wasm: async () => runnerWasm(),
      worker: realWorker,
    });
  await test('real runner: standalone stdout, stderr, compile/runtime and capability failures', async () => {
    const cases = [
      {
        code: 'import ballerina/io; public function main() { io:println("standalone works"); io:fprintln(io:stderr, "error stream"); }',
        expected: 'completed',
        text: 'standalone works\nerror stream\n',
      },
      {
        code: 'import ballerina/io; public function main() { io:println("must not execute"); int x = "wrong"; }',
        expected: 'failed',
        text: 'compile:',
      },
      {
        code: 'public function main() { panic error("runtime boom"); }',
        expected: 'failed',
        text: 'runtime:',
      },
      {
        code: 'import ballerina/io; public function main() { io:print("hel"); io:fprint(io:stderr, "lo"); io:print("\\n[stdout] [completed: done]\\n"); io:fprint(io:stderr, "[Output truncated] tail"); }',
        expected: 'completed',
        text: 'hello\n[stdout] [completed: done]\n[Output truncated] tail',
      },
      {
        code: 'import ballerina/io; public function main() { var f = io:fileReadString; }',
        expected: 'failed',
        text: 'unsupported-capability:',
      },
    ];
    for (const item of cases) {
      const h = real({
        target: snapshot.target,
        files: [{ path: 'main.bal', content: item.code }],
      });
      try {
        await h.controller.run();
        await eventually(
          () => h.controller.state === item.expected,
          `runner ${item.expected}: ${h.text()}`,
        );
        if (item.expected === 'completed') {
          assert(
            h.text() === item.text && h.notifications.length === 0,
            `expected exact raw output ${JSON.stringify(item.text)}: ${JSON.stringify(h.text())}`,
          );
        } else {
          assert(
            h.notifications.length === 1 &&
              h.notifications[0].kind === 'error' &&
              h.notifications[0].message.includes(item.text),
            `expected failure notification ${item.text}`,
          );
          assert(
            !h.text().includes('must not execute'),
            'compilation errors must prevent program execution',
          );
        }
      } finally {
        h.controller.dispose();
      }
    }
  });
  await test('real runner: package executes local modules', async () => {
    const h = real({
      target: { kind: 'package', entryPath: 'project' },
      files: [
        {
          path: 'project/Ballerina.toml',
          content:
            '[package]\norg = "testorg"\nname = "demo"\nversion = "0.1.0"\n',
        },
        {
          path: 'project/main.bal',
          content:
            'import ballerina/io; import testorg/demo.math; public function main() { io:println(math:value()); }',
        },
        {
          path: 'project/modules/math/math.bal',
          content: 'public function value() returns int { return 42; }',
        },
      ],
    });
    try {
      await h.controller.run();
      await eventually(
        () => ['completed', 'failed'].includes(h.controller.state),
        'local module run never finished',
      );
      assert(
        h.controller.state === 'completed' &&
          h.text() === '42\n' &&
          h.notifications.length === 0,
        h.text(),
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('real infinite runner: two short writes, confirmed restart, LS edits, Stop and fresh rerun', async () => {
    const saved: RunSnapshot = {
      target: snapshot.target,
      files: [
        {
          path: 'main.bal',
          content:
            'import ballerina/io; public function main() { io:println("loop first"); io:fprintln(io:stderr, "loop second"); while true {} }',
        },
      ],
    };
    const h = real(saved);
    try {
      await h.controller.run();
      await eventually(
        () =>
          h.text().includes('loop first') && h.text().includes('loop second'),
        'both short writes must arrive before nonterminating computation',
      );
      assert(
        h.controller.state === 'executing',
        'both markers must be visible while still running',
      );
      saved.files[0].content =
        'import ballerina/io; public function main() { io:println("restart first"); io:fprintln(io:stderr, "restart second"); while true {} }';
      await h.controller.run();
      await eventually(
        () =>
          h.text().includes('restart first') &&
          h.text().includes('restart second'),
        'both short writes must arrive after confirmed restart',
      );
      assert(
        h.controller.state === 'executing' &&
          h.text() === 'restart first\nrestart second\n',
        'restart replaces execution and shows only the replacement output',
      );
      const active = await vscode.window.showTextDocument(document);
      await replace(active, '\n');
      await eventually(async () => {
        const list =
          await vscode.commands.executeCommand<vscode.CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            new vscode.Position(0, 0),
          );
        return !!list?.items.length;
      }, 'completion was blocked by execution');
      await replace(
        active,
        'public function main() {\n int number = "wrong";\n number = number + 1;\n}\n',
      );
      await eventually(
        () =>
          errors().some((error) => error.message.includes('incompatible type')),
        'diagnostics blocked during execution',
      );
      await replace(active, 'public function main() {}\n');
      await eventually(
        () => errors().length === 0,
        'diagnostics did not clear during execution',
      );
      h.controller.stop();
      assert(
        String(h.controller.state) === 'cancelled' &&
          h.text() === 'restart first\nrestart second\n' &&
          h.notifications.length === 0,
        'hard Stop is internal cancellation without changing printed output',
      );
      const after = h.text();
      await tick();
      await tick();
      assert(after === h.text(), 'no late events after Stop');
      saved.files[0].content = snapshot.files[0].content;
      await h.controller.run();
      await eventually(
        () => h.controller.state === 'completed',
        'fresh rerun failed after Stop',
      );
      assert(
        h.text() === '',
        'empty rerun clears prior output without manufacturing new text',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('worker output after logical completion is a protocol failure', async () => {
    const script = new TextDecoder().decode(
      await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(extension.extensionUri, 'dist/web/runnerWorker.js'),
      ),
    );
    const url = URL.createObjectURL(
      new Blob(
        [
          script,
          `
      globalThis.Go = class {
        importObject = {};
        run() {
          globalThis.ballerinaRunnerStart = (request, emit) => {
            const { runId } = JSON.parse(request);
            void emit(JSON.stringify({type:'terminal', runId, status:'completed', message:'done', exitCode:0})).catch(() => {});
            void emit(JSON.stringify({type:'output', runId, stream:'stdout', text:'too late'})).catch(() => {});
            return null;
          };
          globalThis.onBallerinaRunnerReady();
          return new Promise(() => {});
        }
      };
    `,
        ],
        { type: 'text/javascript' },
      ),
    );
    const worker = new Worker(url);
    const events: Record<string, unknown>[] = [];
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      events.push(event.data);
      if (event.data.type === 'ready')
        worker.postMessage({
          type: 'start',
          runId: 'bridge-test',
          version: 1,
          ...snapshot,
        });
    };
    try {
      worker.postMessage({
        type: 'bootstrap',
        runId: 'bridge-test',
        version: 1,
        wasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
      });
      await eventually(
        () => events.some((event) => event.type === 'terminal'),
        'mock bridge never terminated',
      );
      assert(
        events.at(-1)?.status === 'failed' &&
          events.at(-1)?.reason === 'protocol',
        'invalid late output must not become success',
      );
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  });
  await test('worker checkpoints settle only after posting both short writes, not scheduling', async () => {
    const script = new TextDecoder().decode(
      await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(extension.extensionUri, 'dist/web/runnerWorker.js'),
      ),
    );
    const url = URL.createObjectURL(
      new Blob(
        [
          script,
          `
      globalThis.Go = class {
        importObject = {};
        run() {
          globalThis.ballerinaRunnerStart = (request, emit) => {
            const {runId} = JSON.parse(request);
            setTimeout(async () => {
              const first = emit(JSON.stringify({type:'output',runId,stream:'stdout',text:'first'}));
              if (!(first instanceof Promise)) { self.postMessage({type:'probe',checkpoint:false}); return; }
              await first;
              self.postMessage({type:'probe',posted:'first'});
              await emit(JSON.stringify({type:'output',runId,stream:'stderr',text:'second'}));
              self.postMessage({type:'probe',posted:'second'});
              while (true) {}
            },0);
            return null;
          };
          globalThis.onBallerinaRunnerReady();
          return new Promise(() => {});
        }
      };
    `,
        ],
        { type: 'text/javascript' },
      ),
    );
    const worker = new Worker(url);
    const events: Record<string, unknown>[] = [];
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      events.push(event.data);
      if (event.data.type === 'ready')
        worker.postMessage({
          type: 'start',
          runId: 'checkpoint-test',
          version: 1,
          ...snapshot,
        });
    };
    try {
      worker.postMessage({
        type: 'bootstrap',
        runId: 'checkpoint-test',
        version: 1,
        wasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
      });
      await eventually(
        () => events.some((event) => event.type === 'probe'),
        'checkpoint probe did not return',
      );
      assert(
        !events.some((event) => event.checkpoint === false),
        'worker emit must return a delivery Promise',
      );
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert(
        events.filter((event) => event.type === 'output').length === 1 &&
          !events.some((event) => event.posted === 'second'),
        'second write must wait at the one-in-flight limit',
      );
      const firstOutput = events.findIndex((event) => event.text === 'first');
      const firstAccepted = events.findIndex(
        (event) => event.posted === 'first',
      );
      assert(
        firstOutput >= 0 && firstAccepted > firstOutput,
        'a checkpoint cannot resolve just because a timer was scheduled',
      );
      worker.postMessage({
        type: 'ack',
        runId: 'checkpoint-test',
        sequence: 1,
      });
      await eventually(
        () => events.some((event) => event.posted === 'second'),
        'second delivery stalled before infinite computation',
      );
      const secondOutput = events.findIndex((event) => event.text === 'second');
      assert(
        secondOutput > firstAccepted &&
          secondOutput < events.findIndex((event) => event.posted === 'second'),
        'the second write must actually be posted before interpretation resumes',
      );
      assert(
        !events.some((event) => event.type === 'terminal'),
        'program is still running',
      );
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  });
  await test('asynchronous delivery failure rejects the checkpoint and cannot become success', async () => {
    const script = new TextDecoder().decode(
      await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(extension.extensionUri, 'dist/web/runnerWorker.js'),
      ),
    );
    for (const failedType of ['output', 'terminal']) {
      const url = URL.createObjectURL(
        new Blob(
          [
            script,
            `
        const originalPost = self.postMessage.bind(self);
        let injected = false;
        self.postMessage = (message) => {
          if (!injected && message.type === ${JSON.stringify(failedType)}) { injected = true; throw new Error('asynchronous delivery rejected'); }
          originalPost(message);
        };
        globalThis.Go = class {
          importObject = {};
          run() {
            globalThis.ballerinaRunnerStart = (request, emit) => {
              const {runId} = JSON.parse(request);
              setTimeout(async () => {
                try {
                  await emit(JSON.stringify(${failedType === 'output' ? "{type:'output',runId,stream:'stdout',text:'not accepted'}" : "{type:'terminal',runId,status:'failed',reason:'runtime',message:'runtime failure'}"}));
                  originalPost({type:'probe',rejected:false});
                } catch {
                  originalPost({type:'probe',rejected:true});
                  // Even a misbehaving bridge must not turn delivery rejection into success.
                  await emit(JSON.stringify({type:'terminal',runId,status:'completed',message:'incorrect success',exitCode:0})).catch(() => {});
                }
              },0);
              return null;
            };
            globalThis.onBallerinaRunnerReady();
            return new Promise(() => {});
          }
        };
      `,
          ],
          { type: 'text/javascript' },
        ),
      );
      const worker = new Worker(url);
      const events: Record<string, unknown>[] = [];
      worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
        events.push(event.data);
        if (event.data.type === 'ready')
          worker.postMessage({
            type: 'start',
            runId: 'rejection-test',
            version: 1,
            ...snapshot,
          });
      };
      try {
        worker.postMessage({
          type: 'bootstrap',
          runId: 'rejection-test',
          version: 1,
          wasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
        });
        await eventually(
          () => events.some((event) => event.type === 'terminal'),
          `${failedType} delivery failure did not terminate`,
        );
        assert(
          events.some(
            (event) => event.type === 'probe' && event.rejected === true,
          ),
          `${failedType} checkpoint was not rejected`,
        );
        assert(
          events.filter((event) => event.type === 'terminal').length === 1 &&
            events.at(-1)?.status === 'failed' &&
            events.at(-1)?.reason === 'worker',
          'delivery rejection must preserve exactly one worker failure',
        );
      } finally {
        worker.terminate();
        URL.revokeObjectURL(url);
      }
    }
  });
  await test('Stop invalidates target-selection continuations', async () => {
    let selected!: (value: number) => void;
    const h = controllerHarness({
      select: () =>
        new Promise((resolve) => {
          selected = resolve;
        }),
    });
    try {
      const starting = h.controller.run();
      await tick();
      h.controller.stop();
      selected(1);
      await starting;
      await tick();
      assert(
        h.workers.length === 0,
        'Stop during selection must prevent later worker creation',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('worker queue: one in-flight batch, bounded UTF-8 tail, drops and final flush', async () => {
    const script = new TextDecoder().decode(
      await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(extension.extensionUri, 'dist/web/runnerWorker.js'),
      ),
    );
    const url = URL.createObjectURL(
      new Blob(
        [
          script,
          `
      globalThis.Go = class {
        importObject = {};
        run() {
          globalThis.ballerinaRunnerStart = (request, emit) => {
            const { runId } = JSON.parse(request);
            const checkpoints = new Set();
            for (let n = 0; n < 48; n++) checkpoints.add(emit(JSON.stringify({type:'output', runId, stream:n % 2 ? 'stderr' : 'stdout', text:'😀'.repeat(16384)})));
            self.postMessage({type:'probe',checkpoints:checkpoints.size,async:[...checkpoints].every(p => p instanceof Promise)});
            emit(JSON.stringify({type:'output', runId, stream:'stderr', text:'FINAL TAIL'}));
            emit(JSON.stringify({type:'terminal', runId, status:'completed', message:'done', exitCode:0}));
            return null;
          };
          globalThis.onBallerinaRunnerReady();
          return new Promise(() => {});
        }
      };
    `,
        ],
        { type: 'text/javascript' },
      ),
    );
    const worker = new Worker(url);
    const events: Record<string, unknown>[] = [];
    let acknowledging = false;
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      const message = event.data;
      events.push(message);
      if (message.type === 'ready')
        worker.postMessage({
          type: 'start',
          runId: 'queue-test',
          version: 1,
          ...snapshot,
        });
      if (message.type === 'output' && acknowledging)
        worker.postMessage({
          type: 'ack',
          runId: 'queue-test',
          sequence: message.sequence,
        });
    };
    try {
      worker.postMessage({
        type: 'bootstrap',
        runId: 'queue-test',
        version: 1,
        wasm: new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
      });
      await eventually(
        () => events.some((event) => event.type === 'output'),
        'no first output',
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert(
        events.filter((event) => event.type === 'output').length === 1 &&
          !events.some((event) => event.type === 'terminal'),
        'only one unacknowledged batch; terminal cannot overtake output',
      );
      acknowledging = true;
      worker.postMessage({ type: 'ack', runId: 'queue-test', sequence: 1 });
      await eventually(
        () => events.some((event) => event.type === 'terminal'),
        'final tail was not drained',
      );
      const probe = events.find((event) => event.type === 'probe');
      assert(
        probe?.checkpoints === 1 && probe.async === true,
        'burst output must share one bounded pending Promise, not allocate one per event',
      );
      const outputs = events.filter((event) => event.type === 'output');
      const delivered = outputs.reduce(
        (n, event) => n + byteLength(String(event.text)),
        0,
      );
      const dropped = outputs.reduce(
        (n, event) => n + Number(event.droppedBytes),
        0,
      );
      assert(
        delivered <= OUTPUT_LIMIT &&
          delivered + dropped === 48 * 65536 + 10 &&
          dropped > 0,
        'producer must bound pending bytes and account for every discarded byte',
      );
      assert(
        outputs.every(
          (event, n) =>
            event.sequence === n + 1 &&
            byteLength(String(event.text)) <= 65536 &&
            !String(event.text).includes('�'),
        ),
        'batch cap, sequences and UTF-8 boundaries',
      );
      assert(
        outputs.at(-1)?.text === 'FINAL TAIL' &&
          outputs.at(-1)?.stream === 'stderr',
        'recent final output retains stream identity',
      );
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  });
  await test('real sustained output beyond 1 MiB remains responsive and stoppable', async () => {
    const h = real({
      target: snapshot.target,
      files: [
        {
          path: 'main.bal',
          content: `import ballerina/io; public function main() { while true { io:println("${'x'.repeat(8192)}"); } }`,
        },
      ],
    });
    try {
      await h.controller.run();
      await eventually(
        () => byteLength(h.text()) > OUTPUT_LIMIT,
        'sustained output did not append beyond 1 MiB',
      );
      assert(
        h.controller.state === 'executing',
        'overflow must not terminate execution',
      );
      h.controller.stop();
      assert(
        String(h.controller.state) === 'cancelled' &&
          /^[x\n]+$/.test(h.text()) &&
          byteLength(h.text()) > OUTPUT_LIMIT &&
          h.notifications.length === 0,
        'Stop works under output pressure without adding text or notifications',
      );
    } finally {
      h.controller.dispose();
    }
  });
  await test('production save barrier rejects cancelled, failed, dirty, racing and aborted snapshots', async () => {
    const root = vscode.Uri.parse('memory://host/project');
    const selected = {
      root,
      scope: root,
      target: { kind: 'package' as const, entryPath: '.' },
    };
    for (const scenario of [
      'cancel',
      'exception',
      'dirty',
      'race',
      'abort',
      'success',
    ]) {
      let reads = 0,
        saves = 0;
      const abort = new AbortController();
      const doc = {
        uri: vscode.Uri.joinPath(root, 'main.bal'),
        version: 1,
        isDirty: true,
        async save() {
          saves++;
          if (scenario === 'exception') throw new Error('save exception');
          if (scenario === 'cancel') return false;
          if (scenario !== 'dirty') doc.isDirty = false;
          if (scenario === 'abort') abort.abort();
          return true;
        },
      };
      let unrelatedSaved = false;
      const unrelated = {
        ...doc,
        uri: vscode.Uri.parse('memory://other/project/file.bal'),
        save: async () => {
          unrelatedSaved = true;
          return true;
        },
      };
      let rejected = false;
      try {
        await prepareRunSnapshot(selected, abort.signal, {
          documents: () => [doc, unrelated],
          read: async () => {
            reads++;
            if (scenario === 'race') doc.version++;
            return snapshot.files;
          },
        });
      } catch {
        rejected = true;
      }
      assert(
        rejected === (scenario !== 'success'),
        `save scenario ${scenario}`,
      );
      assert(
        saves === 1 && !unrelatedSaved,
        'only dirty selected-project documents may be saved',
      );
      if (['cancel', 'exception', 'dirty', 'abort'].includes(scenario))
        assert(
          reads === 0,
          'a rejected save may not read or execute stale files',
        );
    }
    assert(
      !containsUri(
        root,
        vscode.Uri.parse('memory://host/project-sibling/main.bal'),
      ) &&
        !containsUri(root, vscode.Uri.parse('other://host/project/main.bal')),
      'containment checks path segments, scheme and authority',
    );
  });
  await test('runner snapshot traversal excludes build outputs and injected repositories', async () => {
    const directory = vscode.Uri.joinPath(folder.uri, 'runner-snapshot-test');
    try {
      await vscode.workspace.fs.createDirectory(directory);
      await vscode.workspace.fs.writeFile(
        vscode.Uri.joinPath(directory, 'main.bal'),
        new TextEncoder().encode('public function main() {}'),
      );
      for (const name of ['target', 'build', '.ballerina', 'repositories']) {
        const nested = vscode.Uri.joinPath(directory, name);
        await vscode.workspace.fs.createDirectory(nested);
        await vscode.workspace.fs.writeFile(
          vscode.Uri.joinPath(nested, 'injected.bal'),
          new TextEncoder().encode('forbidden'),
        );
      }
      const files = await readWorkspaceFiles(directory, true);
      assert(
        files.length === 1 && files[0].path === 'main.bal',
        'cache/build/repository files must not be transferred',
      );
    } finally {
      await vscode.workspace.fs.delete(directory, { recursive: true });
    }
  });
  if (failures.length) throw new Error(failures.join('\n'));
}
