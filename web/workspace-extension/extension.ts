import * as vscode from 'vscode';

interface Entry {
  path: string;
  type: vscode.FileType;
  ctime: number;
  mtime: number;
  content: Uint8Array;
}

const encoder = new TextEncoder();
const seeds: Record<string, string> = {
  '/workspace/Ballerina.toml':
    '[package]\norg = "demo"\nname = "browser_demo"\nversion = "0.1.0"\n',
  '/workspace/main.bal':
    'public function main() {\n    int number = "wrong";\n    number = number + 1;\n}\n',
};

function persist(
  db: IDBDatabase,
  entries: Entry[],
  deleted: string[] = [],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('entries', 'readwrite');
    const store = tx.objectStore('entries');
    for (const path of deleted) store.delete(path);
    for (const entry of entries) store.put(entry);
    // Request errors abort by default. Wait for the rollback, not the earlier error event,
    // before allowing another mutation to validate and snapshot the committed state.
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(tx.error ?? new Error('Workspace storage transaction aborted'));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('nutcracker-demo-v1', 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore('entries', { keyPath: 'path' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(new Error('Workspace database upgrade is blocked'));
  });
}

async function restore(db: IDBDatabase): Promise<Map<string, Entry>> {
  const entries = await new Promise<Entry[]>((resolve, reject) => {
    const tx = db.transaction('entries');
    const request = tx.objectStore('entries').getAll();
    tx.oncomplete = () => resolve(request.result as Entry[]);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
  const restored = new Map(entries.map((entry) => [entry.path, entry]));
  const missing: Entry[] = [];
  for (const path of ['/', '/workspace', ...Object.keys(seeds)]) {
    if (restored.has(path)) continue;
    const entry: Entry = {
      path,
      type: path in seeds ? vscode.FileType.File : vscode.FileType.Directory,
      ctime: Date.now(),
      mtime: Date.now(),
      content: encoder.encode(seeds[path] ?? ''),
    };
    missing.push(entry);
    restored.set(path, entry);
  }
  await persist(db, missing);
  return restored;
}

class DemoFileSystem implements vscode.FileSystemProvider {
  private readonly changes = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  readonly onDidChangeFile = this.changes.event;
  private mutations: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: IDBDatabase,
    private readonly entries: Map<string, Entry>,
  ) {}

  private mutate(operation: () => Promise<void>): Promise<void> {
    const pending = this.mutations.then(operation);
    // Preserve the caller's rejection without poisoning subsequent mutations.
    this.mutations = pending.catch(() => {});
    return pending;
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }
  dispose(): void {
    this.changes.dispose();
    this.db.close();
  }

  private path(uri: vscode.Uri): string {
    const path = uri.path.replace(/\/$/, '') || '/';
    if (
      uri.scheme !== 'nutcracker-demo' ||
      uri.authority ||
      uri.query ||
      uri.fragment ||
      path.split('/').some((part) => part === '..' || part === '.') ||
      (path !== '/' && path !== '/workspace' && !path.startsWith('/workspace/'))
    ) {
      throw vscode.FileSystemError.NoPermissions(uri);
    }
    return path;
  }
  private get(uri: vscode.Uri): Entry {
    const entry = this.entries.get(this.path(uri));
    if (!entry) throw vscode.FileSystemError.FileNotFound(uri);
    return entry;
  }
  stat(uri: vscode.Uri): vscode.FileStat {
    const entry = this.get(uri);
    return {
      type: entry.type,
      ctime: entry.ctime,
      mtime: entry.mtime,
      size: entry.content.byteLength,
    };
  }
  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    if (this.get(uri).type !== vscode.FileType.Directory)
      throw vscode.FileSystemError.FileNotADirectory(uri);
    const prefix = this.path(uri).replace(/\/$/, '') + '/';
    return [...this.entries.values()]
      .filter(
        (entry) =>
          entry.path.startsWith(prefix) &&
          !entry.path.slice(prefix.length).includes('/') &&
          entry.path !== prefix,
      )
      .map((entry) => [entry.path.slice(prefix.length), entry.type]);
  }
  readFile(uri: vscode.Uri): Uint8Array {
    const entry = this.get(uri);
    if (entry.type !== vscode.FileType.File)
      throw vscode.FileSystemError.FileIsADirectory(uri);
    return entry.content.slice();
  }
  private parent(uri: vscode.Uri): void {
    const path = this.path(uri);
    const parent = this.entries.get(
      path.slice(0, path.lastIndexOf('/')) || '/',
    );
    if (!parent) throw vscode.FileSystemError.FileNotFound(uri);
    if (parent.type !== vscode.FileType.Directory)
      throw vscode.FileSystemError.FileNotADirectory(uri);
  }
  writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    return this.mutate(async () => {
      const path = this.path(uri),
        previous = this.entries.get(path);
      if (!previous && !options.create)
        throw vscode.FileSystemError.FileNotFound(uri);
      if (previous && !options.overwrite)
        throw vscode.FileSystemError.FileExists(uri);
      if (previous?.type === vscode.FileType.Directory)
        throw vscode.FileSystemError.FileIsADirectory(uri);
      this.parent(uri);
      const entry: Entry = {
        path,
        content: content.slice(),
        type: vscode.FileType.File,
        ctime: previous?.ctime ?? Date.now(),
        mtime: Date.now(),
      };
      await persist(this.db, [entry]);
      this.entries.set(path, entry);
      this.changes.fire([
        {
          uri,
          type: previous
            ? vscode.FileChangeType.Changed
            : vscode.FileChangeType.Created,
        },
      ]);
    });
  }
  createDirectory(uri: vscode.Uri): Promise<void> {
    return this.mutate(async () => {
      const path = this.path(uri);
      const previous = this.entries.get(path);
      if (previous?.type === vscode.FileType.Directory) return;
      if (previous) throw vscode.FileSystemError.FileExists(uri);
      this.parent(uri);
      const entry: Entry = {
        path,
        content: new Uint8Array(),
        type: vscode.FileType.Directory,
        ctime: Date.now(),
        mtime: Date.now(),
      };
      await persist(this.db, [entry]);
      this.entries.set(path, entry);
      this.changes.fire([{ uri, type: vscode.FileChangeType.Created }]);
    });
  }
  delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    return this.mutate(async () => {
      const path = this.path(uri);
      this.get(uri);
      if (path === '/' || path === '/workspace')
        throw vscode.FileSystemError.NoPermissions(uri);
      const children = [...this.entries.keys()].filter((key) =>
        key.startsWith(path + '/'),
      );
      if (children.length && !options.recursive)
        throw vscode.FileSystemError.NoPermissions('Directory is not empty');
      const deleted = [path, ...children];
      await persist(this.db, [], deleted);
      for (const key of deleted) this.entries.delete(key);
      this.changes.fire(
        deleted.map((key) => ({
          uri: uri.with({ path: key }),
          type: vscode.FileChangeType.Deleted,
        })),
      );
    });
  }
  rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: { overwrite: boolean },
  ): Promise<void> {
    return this.mutate(async () => {
      const oldPath = this.path(oldUri),
        newPath = this.path(newUri);
      this.get(oldUri);
      if (oldPath === newPath) return;
      if (
        oldPath === '/' ||
        oldPath === '/workspace' ||
        newPath === '/' ||
        newPath === '/workspace' ||
        newPath.startsWith(oldPath + '/') ||
        oldPath.startsWith(newPath + '/')
      )
        throw vscode.FileSystemError.NoPermissions(oldUri);
      this.parent(newUri);
      if (this.entries.has(newPath) && !options.overwrite)
        throw vscode.FileSystemError.FileExists(newUri);
      const moved = [...this.entries.values()].filter(
        (entry) =>
          entry.path === oldPath || entry.path.startsWith(oldPath + '/'),
      );
      const replaced = [...this.entries.keys()].filter(
        (key) => key === newPath || key.startsWith(newPath + '/'),
      );
      const deleted = [...moved.map((entry) => entry.path), ...replaced];
      const updated = moved.map((entry) => ({
        ...entry,
        path: newPath + entry.path.slice(oldPath.length),
        mtime: Date.now(),
      }));
      await persist(this.db, updated, deleted);
      for (const key of deleted) this.entries.delete(key);
      for (const entry of updated) this.entries.set(entry.path, entry);
      this.changes.fire([
        { uri: oldUri, type: vscode.FileChangeType.Deleted },
        { uri: newUri, type: vscode.FileChangeType.Created },
      ]);
    });
  }
}

export async function activate(
  context: vscode.ExtensionContext,
): Promise<void> {
  const db = await openDatabase();
  try {
    const provider = new DemoFileSystem(db, await restore(db));
    context.subscriptions.push(
      provider,
      vscode.workspace.registerFileSystemProvider('nutcracker-demo', provider, {
        isCaseSensitive: true,
      }),
    );
  } catch (error) {
    db.close();
    throw error;
  }
}
