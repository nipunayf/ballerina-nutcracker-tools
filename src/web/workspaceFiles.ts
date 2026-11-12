import * as vscode from 'vscode';

export interface WorkspaceFile {
  path: string;
  content: string;
  isDir: false;
}

/** Saved files only: open, dirty documents are synchronized by the LSP client. */
export async function readWorkspaceFiles(
  root: vscode.Uri,
): Promise<WorkspaceFile[]> {
  const files: WorkspaceFile[] = [];
  const decoder = new TextDecoder();
  async function visit(directory: vscode.Uri, prefix: string): Promise<void> {
    for (const [name, type] of await vscode.workspace.fs.readDirectory(
      directory,
    )) {
      const uri = vscode.Uri.joinPath(directory, name);
      const path = `${prefix}${name}`;
      if (type === vscode.FileType.Directory) {
        await visit(uri, `${path}/`);
      } else if (type === vscode.FileType.File && /\.(bal|toml)$/.test(name)) {
        files.push({
          path,
          content: decoder.decode(await vscode.workspace.fs.readFile(uri)),
          isDir: false,
        });
      }
    }
  }
  await visit(root, '');
  return files;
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
