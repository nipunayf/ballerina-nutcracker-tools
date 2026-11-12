import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectVSIX, runtimeFiles } from './launch.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const allowed = [
  'package.json',
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  ...runtimeFiles,
];
const normalize = (path) =>
  path === 'readme.md'
    ? 'README.md'
    : path === 'LICENSE.txt'
      ? 'LICENSE'
      : path;

export function checkSelectedFiles(files) {
  const selected = files.map(normalize);
  for (const path of selected)
    if (!allowed.includes(path))
      throw new Error(`Unexpected packaged file: ${path}`);
  for (const path of allowed)
    if (!selected.includes(path))
      throw new Error(`Missing packaged file: ${path}`);
}

export async function checkRuntimeBytes(entries, sourceDir = root) {
  for (const path of runtimeFiles) {
    const built = await readFile(join(sourceDir, path));
    if (!entries.get('extension/' + path)?.equals(built)) {
      throw new Error(`Packaged runtime differs from current build: ${path}`);
    }
  }
}

export async function packageExtension() {
  const run = (command, args, capture = false) =>
    execFileSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: capture ? 'pipe' : 'inherit',
    });
  run('npm', ['run', 'build:ls']);
  run('npm', ['run', 'build']);
  const vsce = join(root, 'node_modules/@vscode/vsce/vsce');
  const listing = run(process.execPath, [vsce, 'ls', '--no-dependencies'], true)
    .trim()
    .split(/\r?\n/);
  checkSelectedFiles(listing);
  await mkdir(join(root, 'dist'), { recursive: true });
  const stage = await mkdtemp(join(root, 'dist/package-'));
  try {
    const vsix = join(stage, 'nutcracker.vsix');
    run(process.execPath, [
      vsce,
      'package',
      '--target',
      'web',
      '--no-dependencies',
      '--out',
      vsix,
    ]);
    const { entries } = await inspectVSIX(vsix);
    checkSelectedFiles(
      [...entries]
        .filter(
          ([name, content]) =>
            name.startsWith('extension/') && content !== null,
        )
        .map(([name]) => name.slice('extension/'.length)),
    );
    const wrappers = ['[Content_Types].xml', 'extension.vsixmanifest'];
    for (const [name, content] of entries)
      if (
        content !== null &&
        !name.startsWith('extension/') &&
        !wrappers.includes(name)
      )
        throw new Error(`Unexpected VSIX wrapper: ${name}`);
    await checkRuntimeBytes(entries);
    await rename(vsix, join(root, 'dist/nutcracker.vsix'));
    console.log('Verified dist/nutcracker.vsix');
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  packageExtension().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
