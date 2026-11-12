import { test, expect } from '@playwright/test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { getBase, launch, serveSite } from '../../scripts/launch.mjs';
import { build } from 'esbuild';

const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
const corrected =
  'public function main() {\n    int number = 1;\n    number = number + 1;\n}\n';

async function command(page, title) {
  await page.keyboard.press('F1');
  const input = page.locator('.quick-input-widget input');
  await input.fill('>' + title);
  await page
    .locator('.quick-input-list .monaco-list-row')
    .filter({ hasText: title })
    .first()
    .click();
  await expect(page.locator('.quick-input-widget')).toBeHidden();
}
async function replace(page, text) {
  await page.locator('.monaco-editor .view-lines').first().click();
  await page.keyboard.press(`${modifier}+a`);
  if (text) await page.keyboard.insertText(text);
  else await page.keyboard.press('Backspace');
}
async function openMain(page) {
  await page.getByRole('treeitem', { name: /main.bal/ }).dblclick();
  await expect(
    page.locator('.monaco-editor .view-lines').first(),
  ).toContainText('public function main');
}
async function workspaceWorker(page) {
  for (const worker of page.workers()) {
    if (
      await worker
        .evaluate(
          () =>
            typeof indexedDB !== 'undefined' &&
            typeof globalThis.languageServerReady === 'undefined',
        )
        .catch(() => false)
    ) {
      const databases = await worker.evaluate(() => indexedDB.databases());
      if (databases.some((db) => db.name === 'nutcracker-demo-v1'))
        return worker;
    }
  }
  throw new Error('Persistent workspace helper was not ready');
}

for (const basePath of ['/', '/vscode-web/']) {
  test(`packaged browser demonstration at ${basePath}`, async ({
    page,
  }, testInfo) => {
    const stateDir = await realpath(
      await mkdtemp(join(tmpdir(), 'nutcracker-browser-')),
    );
    let host;
    const failures = [],
      assets = new Map(),
      warnings = [];
    let injectingSaveFailure = false;
    let reloading = false;
    const shutdownWarning = (text) =>
      reloading &&
      text.includes('/out/vs/workbench/workbench.web.main.internal.js:') &&
      /DisposableMap that has already been disposed|IndexedDB database 'vscode-web-db' is closed|Failed to execute 'abort' on 'IDBTransaction': The transaction has finished|CodeExpectedError: unknown error/.test(
        text,
      );
    const reloadEditor = async () => {
      reloading = true;
      await page.reload();
      await expect(
        page.locator('.monaco-editor .view-lines').first(),
      ).toContainText('persisted through editor save');
      await expect
        .poll(async () =>
          Promise.all(
            page
              .workers()
              .map((worker) =>
                worker
                  .evaluate(() => globalThis.languageServerReady === true)
                  .catch(() => false),
              ),
          ),
        )
        .toContain(true);
      reloading = false;
    };
    page.on('pageerror', (error) => {
      if (shutdownWarning(String(error) + error.stack))
        warnings.push(String(error));
      else failures.push(String(error));
    });
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const text = message.text();
      // Known pinned-workbench baseline only. Missing nls responses are checked by URL below.
      if (
        new URL(
          message.location().url || 'http://localhost/',
        ).pathname.endsWith('/package.nls.json') ||
        /(?:No file system provider found for resource|Unable to read file) 'nutcracker-demo:\/workspace\/\.vscode\/|\[lifecycle\] Long running operations during shutdown are unsupported in the web/.test(
          text,
        ) ||
        shutdownWarning(text)
      )
        warnings.push(text);
      else if (
        injectingSaveFailure &&
        /Failed to save 'main.bal'|Workspace storage transaction (aborted|failed)/.test(
          text,
        )
      )
        warnings.push(text);
      else failures.push(text);
    });
    page.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (
        /ballerina-ls\.wasm$|nutcracker\/dist\/web\/(worker|extension)\.js$|nutcracker-demo-workspace\/extension\.js$/.test(
          path,
        )
      )
        assets.set(path, {
          status: response.status(),
          type: response.headers()['content-type'],
        });
      if (response.status() >= 400 && !path.endsWith('/package.nls.json'))
        failures.push(`${response.status()} ${path}`);
    });
    page.on('requestfailed', (request) => {
      if (request.failure()?.errorText !== 'net::ERR_ABORTED')
        failures.push(`${request.failure()?.errorText} ${request.url()}`);
    });
    try {
      const build = process.env.VSCODE_WEB_BUILD ?? (await getBase());
      host = await launch({
        build,
        vsix: resolve(process.env.NUTCRACKER_VSIX ?? 'dist/nutcracker.vsix'),
        stateDir,
        port: 0,
        basePath,
      });
      await page.goto(host.url);
      await expect(
        page.getByRole('treeitem', { name: /main.bal/ }),
      ).toBeVisible();
      await openMain(page);
      await command(page, 'Problems: Focus on Problems View');
      await expect(page.locator('.markers-panel')).toContainText(
        'incompatible type',
      );
      await replace(page, corrected);
      await expect(page.locator('.markers-panel')).not.toContainText(
        'incompatible type',
      );
      await expect(page.locator('.tab.dirty')).toBeVisible();
      await replace(page, '');
      await command(page, 'Trigger Suggest');
      const suggestions = page.locator('.suggest-widget.visible');
      await expect(
        suggestions.getByText('function', { exact: true }).first(),
      ).toBeVisible();
      await expect(
        suggestions
          .locator('.monaco-list-row')
          .filter({ has: page.getByText('function', { exact: true }) })
          .first()
          .locator('.codicon-symbol-snippet'),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      await replace(
        page,
        'import ballerina/io;\n\npublic function main() {\n    \n}\n',
      );
      await page.keyboard.press('Control+g');
      await page.locator('.quick-input-widget input').fill(':4:5');
      await page.keyboard.press('Enter');
      await expect(page.locator('.quick-input-widget')).toBeHidden();
      await expect(
        page.getByRole('button', { name: 'Ln 4, Col 5', exact: true }),
      ).toBeVisible();
      await page.keyboard.type('io:println(', { delay: 80 });
      await expect(
        page.locator('.parameter-hints-widget.visible'),
      ).toContainText('println');
      await page.keyboard.press('Escape');
      const saved = corrected + '// persisted through editor save\n';
      await replace(page, saved);
      await page.keyboard.press(`${modifier}+s`);
      await expect(page.locator('.tab.dirty')).toHaveCount(0);
      await reloadEditor();
      await expect(
        page.locator('.monaco-editor .view-lines').first(),
      ).toContainText('persisted through editor save');
      const helper = await workspaceWorker(page);
      await helper.evaluate(async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('nutcracker-demo-v1', 1);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction('entries', 'readwrite');
          tx.objectStore('entries').delete('/workspace/Ballerina.toml');
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
        });
        db.close();
      });
      await reloadEditor();
      await expect(
        page.getByRole('treeitem', { name: /Ballerina.toml/ }),
      ).toBeVisible();
      await expect(
        page.locator('.monaco-editor .view-lines').first(),
      ).toContainText('persisted through editor save');
      // A rejected persistent transaction must not update the in-memory file or report save success.
      const restoredHelper = await workspaceWorker(page);
      await restoredHelper.evaluate(() => {
        const original = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (...args) {
          const tx = original.apply(this, args);
          if (this.name === 'nutcracker-demo-v1' && args[1] === 'readwrite') {
            IDBDatabase.prototype.transaction = original;
            queueMicrotask(() => tx.abort());
          }
          return tx;
        };
      });
      injectingSaveFailure = true;
      await replace(page, corrected + '// must not persist\n');
      await page.keyboard.press(`${modifier}+s`);
      await expect(
        page.getByText(/Failed to save 'main.bal'/).first(),
      ).toBeVisible();
      await expect(page.locator('.tab.dirty')).toBeVisible();
      // Reload discards the failed edit; prevent an unsaved-changes dialog from blocking the test.
      page.on('dialog', (dialog) => dialog.accept());
      await reloadEditor();
      await expect(
        page.locator('.monaco-editor .view-lines').first(),
      ).toContainText('persisted through editor save');
      await expect(
        page.locator('.monaco-editor .view-lines').first(),
      ).not.toContainText('must not persist');
      expect(
        [...assets.keys()].some((path) => path.endsWith('/worker.js')),
      ).toBe(true);
      expect(
        [...assets.keys()].some((path) => path.endsWith('/extension.js')),
      ).toBe(true);
      const wasm = [...assets].find(([path]) =>
        path.endsWith('/ballerina-ls.wasm'),
      );
      expect(wasm?.[1]).toEqual({ status: 200, type: 'application/wasm' });
      for (const [path, asset] of assets) {
        expect(path.startsWith(basePath)).toBe(true);
        expect(asset.status).toBe(200);
      }
      await expect
        .poll(async () =>
          Promise.all(
            page
              .workers()
              .map((worker) =>
                worker
                  .evaluate(() => globalThis.languageServerReady === true)
                  .catch(() => false),
              ),
          ),
        )
        .toContain(true);
      expect(failures).toEqual([]);
    } finally {
      await testInfo.attach('browser-events', {
        body: JSON.stringify(
          { failures, warnings, assets: [...assets] },
          null,
          2,
        ),
        contentType: 'application/json',
      });
      await page.close();
      await host?.close();
      await rm(stateDir, { recursive: true, force: true });
    }
  });
}

// Supplementary provider regressions use the real helper with Chromium IndexedDB.
// The vscode mock captures its provider; no test extension or production probe is installed.
for (const order of ['rename-first', 'save-first']) {
  test(`workspace mutations serialize ${order} and recover after rejection`, async ({
    page,
  }) => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), 'nutcracker-mutations-')),
    );
    let host;
    try {
      await writeFile(
        join(directory, 'index.html'),
        '<!doctype html><title>Workspace mutation test</title>',
      );
      host = await serveSite({ site: directory, port: 0 });
      await page.goto(host.url);
      const bundle = await build({
        entryPoints: ['web/workspace-extension/extension.ts'],
        bundle: true,
        platform: 'browser',
        format: 'cjs',
        target: 'es2022',
        external: ['vscode'],
        write: false,
      });
      const result = await page.evaluate(
        async ({ code, order }) => {
          let provider;
          const subscriptions = [];
          const vscode = {
            FileType: { File: 1, Directory: 2 },
            FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
            EventEmitter: class {
              event = () => ({ dispose() {} });
              fire() {}
              dispose() {}
            },
            Disposable: class {
              constructor(dispose) {
                this.dispose = dispose;
              }
            },
            FileSystemError: Object.fromEntries(
              [
                'NoPermissions',
                'FileNotFound',
                'FileNotADirectory',
                'FileIsADirectory',
                'FileExists',
              ].map((code) => [
                code,
                () => Object.assign(new Error(code), { code }),
              ]),
            ),
            workspace: {
              registerFileSystemProvider(scheme, value) {
                if (scheme !== 'nutcracker-demo')
                  throw new Error('Unexpected filesystem scheme');
                provider = value;
                return { dispose() {} };
              },
            },
          };
          const module = { exports: {} };
          new Function('module', 'exports', 'require', code)(
            module,
            module.exports,
            (id) => {
              if (id !== 'vscode')
                throw new Error(`Unexpected browser import: ${id}`);
              return vscode;
            },
          );
          await module.exports.activate({ subscriptions });
          const uri = (path) => ({
            scheme: 'nutcracker-demo',
            authority: '',
            query: '',
            fragment: '',
            path,
            with: (value) => uri(value.path ?? path),
          });
          const encoder = new TextEncoder(),
            decoder = new TextDecoder();
          const options = { create: true, overwrite: true };
          const oldDirectory = uri('/workspace/before'),
            newDirectory = uri('/workspace/after');
          const oldFile = uri('/workspace/before/child.txt'),
            newFile = uri('/workspace/after/child.txt');
          await provider.createDirectory(oldDirectory);
          await provider.writeFile(
            oldFile,
            encoder.encode('original'),
            options,
          );
          const rename = () =>
            provider.rename(oldDirectory, newDirectory, { overwrite: false });
          const save = () =>
            provider.writeFile(
              oldFile,
              encoder.encode('saved before rename'),
              options,
            );
          const overlapping =
            order === 'rename-first' ? [rename(), save()] : [save(), rename()];
          const initial = await Promise.allSettled(overlapping);
          const renamedContent = decoder.decode(provider.readFile(newFile));
          const validation = await Promise.allSettled([
            provider.writeFile(
              oldFile,
              encoder.encode('invalid parent'),
              options,
            ),
          ]);
          const originalTransaction = IDBDatabase.prototype.transaction;
          let injected = false,
            aborted = false,
            recoveryAfterAbort = false;
          IDBDatabase.prototype.transaction = function (...args) {
            const tx = originalTransaction.apply(this, args);
            if (this.name === 'nutcracker-demo-v1' && args[1] === 'readwrite') {
              if (!injected) {
                injected = true;
                tx.addEventListener('abort', () => {
                  aborted = true;
                });
                queueMicrotask(() => tx.abort());
              } else {
                recoveryAfterAbort = aborted;
                IDBDatabase.prototype.transaction = originalTransaction;
              }
            }
            return tx;
          };
          const recovery = await Promise.allSettled([
            provider.writeFile(
              newFile,
              encoder.encode('must not commit'),
              options,
            ),
            provider.writeFile(
              newFile,
              encoder.encode('written after rejection'),
              options,
            ),
          ]);
          const recoveryContent = decoder.decode(provider.readFile(newFile));
          const createdDirectory = uri('/workspace/created'),
            createdFile = uri('/workspace/created/child.txt');
          const created = await Promise.allSettled([
            provider.createDirectory(createdDirectory),
            provider.writeFile(
              createdFile,
              encoder.encode('created after parent'),
              options,
            ),
          ]);
          const deleted = await Promise.allSettled([
            provider.delete(createdDirectory, { recursive: true }),
            provider.writeFile(
              createdFile,
              encoder.encode('must not recreate orphan'),
              options,
            ),
          ]);
          const db = await new Promise((resolve, reject) => {
            const request = indexedDB.open('nutcracker-demo-v1', 1);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          const entries = await new Promise((resolve, reject) => {
            const tx = db.transaction('entries');
            const request = tx.objectStore('entries').getAll();
            tx.oncomplete = () => resolve(request.result);
            tx.onabort = () => reject(tx.error);
          });
          const orphans = entries.filter(
            (entry) =>
              entry.path !== '/' &&
              !entries.some(
                (parent) =>
                  parent.path ===
                    (entry.path.slice(0, entry.path.lastIndexOf('/')) || '/') &&
                  parent.type === 2,
              ),
          );
          const persisted = entries.find(
            (entry) => entry.path === newFile.path,
          );
          const result = {
            initial: initial.map((value) => value.status),
            renamedContent,
            validation: validation.map((value) => value.status),
            recovery: recovery.map((value) => value.status),
            recoveryContent,
            recoveryAfterAbort,
            created: created.map((value) => value.status),
            deleted: deleted.map((value) => value.status),
            orphanPaths: orphans.map((entry) => entry.path),
            persistedContent: decoder.decode(persisted.content),
          };
          db.close();
          for (const disposable of subscriptions.reverse())
            disposable.dispose();
          return result;
        },
        { code: bundle.outputFiles[0].text, order },
      );
      expect.soft(result.orphanPaths).toEqual([]);
      expect(result.initial).toEqual(
        order === 'rename-first'
          ? ['fulfilled', 'rejected']
          : ['fulfilled', 'fulfilled'],
      );
      expect(result.renamedContent).toBe(
        order === 'rename-first' ? 'original' : 'saved before rename',
      );
      expect(result.validation).toEqual(['rejected']);
      expect(result.recovery).toEqual(['rejected', 'fulfilled']);
      expect(result.recoveryAfterAbort).toBe(true);
      expect(result.recoveryContent).toBe('written after rejection');
      expect(result.persistedContent).toBe('written after rejection');
      expect(result.created).toEqual(['fulfilled', 'fulfilled']);
      expect(result.deleted).toEqual(['fulfilled', 'rejected']);
    } finally {
      await page.close();
      await host?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
