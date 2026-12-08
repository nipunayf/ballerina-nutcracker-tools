import * as vscode from 'vscode';

export interface WorkspaceFile {
  path: string;
  content: string;
  isDir: false;
}

/** Saved files only: open, dirty documents are synchronized by the LSP client. */
export async function readWorkspaceFiles(
  root: vscode.Uri,
  runner = false,
  signal?: AbortSignal,
): Promise<WorkspaceFile[]> {
  const files: WorkspaceFile[] = [];
  const decoder = new TextDecoder();
  async function visit(directory: vscode.Uri, prefix: string): Promise<void> {
    signal?.throwIfAborted();
    for (const [name, type] of await vscode.workspace.fs.readDirectory(
      directory,
    )) {
      signal?.throwIfAborted();
      if (
        runner &&
        ['.ballerina', 'target', 'build', '.git', 'repositories'].includes(name)
      )
        continue;
      const uri = vscode.Uri.joinPath(directory, name);
      const path = `${prefix}${name}`;
      if (type === vscode.FileType.Directory) {
        await visit(uri, `${path}/`);
      } else if (type === vscode.FileType.File && /\.(bal|toml)$/.test(name)) {
        files.push({
          path,
          content: (runner
            ? new TextDecoder('utf-8', { fatal: true })
            : decoder
          ).decode(await vscode.workspace.fs.readFile(uri)),
          isDir: false,
        });
      }
    }
  }
  await visit(root, '');
  return files;
}

export function containsUri(root: vscode.Uri, uri: vscode.Uri): boolean {
  const path = root.path.replace(/\/$/, '');
  return (
    uri.scheme === root.scheme &&
    uri.authority === root.authority &&
    (uri.path === path || uri.path.startsWith(`${path}/`))
  );
}

export function relativePath(root: vscode.Uri, uri: vscode.Uri): string {
  if (!containsUri(root, uri)) throw new Error('URI is outside the workspace');
  return uri.path.slice(root.path.replace(/\/$/, '').length).replace(/^\//, '');
}

export function uriConverters(root: vscode.Uri): {
  code2Protocol: (uri: vscode.Uri) => string;
  protocol2Code: (value: string) => vscode.Uri;
} {
  const rootPath = root.path.replace(/\/$/, '');
  return {
    code2Protocol(uri) {
      if (
        uri.scheme === root.scheme &&
        uri.authority === root.authority &&
        (uri.path === rootPath || uri.path.startsWith(`${rootPath}/`))
      ) {
        return uri
          .with({
            scheme: 'file',
            authority: '',
            path: `/workspace${uri.path.slice(rootPath.length)}`,
          })
          .toString();
      }
      return uri.toString();
    },
    protocol2Code(value) {
      const uri = vscode.Uri.parse(value);
      if (
        uri.scheme === 'file' &&
        (uri.path === '/workspace' || uri.path.startsWith('/workspace/'))
      ) {
        return root.with({
          path: `${rootPath}${uri.path.slice('/workspace'.length)}`,
          query: uri.query,
          fragment: uri.fragment,
        });
      }
      return uri;
    },
  };
}
