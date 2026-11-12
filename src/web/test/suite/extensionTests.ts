import * as vscode from 'vscode';
import { startWorker } from '../../extension';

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
  if (failures.length) throw new Error(failures.join('\n'));
}
