import { constants, createReadStream } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import yauzl from 'yauzl';
import { applyOutputReset } from './vscode-output-reset.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const runtimeFiles = [
  'dist/web/extension.js',
  'dist/web/worker.js',
  'dist/web/runnerWorker.js',
  'dist/ballerina-ls.wasm',
  'dist/ballerina-runner.wasm',
  'language-configuration.json',
  'syntaxes/ballerina.tmLanguage',
];

function archivePath(name) {
  // Archive names are POSIX paths even on Windows. Reject ambiguous spellings.
  if (
    !name ||
    name.includes('\\') ||
    name.includes('\0') ||
    isAbsolute(name) ||
    /^[a-z]:/i.test(name) ||
    name.split('/').includes('..')
  ) {
    throw new Error(`Unsafe archive path: ${name}`);
  }
  const normalized = name.replace(/^(\.\/)+/, '').replace(/\/$/, '');
  if (
    !normalized ||
    normalized.split('/').some((part) => !part || part === '.')
  )
    throw new Error(`Invalid archive path: ${name}`);
  return normalized;
}

export async function readZip(file) {
  const zip = await new Promise((resolve, reject) =>
    yauzl.open(
      file,
      { lazyEntries: true, strictFileNames: true },
      (error, archive) => (error ? reject(error) : resolve(archive)),
    ),
  );
  const entries = new Map();
  try {
    await new Promise((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', async (entry) => {
        try {
          const name = archivePath(entry.fileName);
          const type = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (type && type !== 0o100000 && type !== 0o040000)
            throw new Error(
              `Unsupported archive link or special file: ${name}`,
            );
          if (entries.has(name))
            throw new Error(`Duplicate archive path: ${name}`);
          if (entry.fileName.endsWith('/')) entries.set(name, null);
          else {
            const stream = await new Promise((resolve, reject) =>
              zip.openReadStream(entry, (error, stream) =>
                error ? reject(error) : resolve(stream),
              ),
            );
            const chunks = [];
            for await (const chunk of stream) chunks.push(chunk);
            entries.set(name, Buffer.concat(chunks));
          }
          zip.readEntry();
        } catch (error) {
          reject(error);
        }
      });
      zip.readEntry();
    });
    return entries;
  } finally {
    zip.close();
  }
}

async function absent(path) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

async function noSymlinks(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    if (!(await absent(current)) && (await lstat(current)).isSymbolicLink())
      throw new Error(`Unsafe symlink path: ${current}`);
    if (current === dirname(current)) return;
  }
}

export async function extractTar(file, destination) {
  await noSymlinks(dirname(destination));
  if (!(await absent(destination)))
    throw new Error('Extraction destination must not exist');
  let invalid;
  const seen = new Set();
  // Inspect every header first. No writes, including mkdir, happen until validated.
  await tar.t({
    file,
    strict: true,
    onReadEntry(entry) {
      try {
        const name = archivePath(entry.path);
        if (!['File', 'Directory', 'OldFile'].includes(entry.type))
          throw new Error(
            `Unsupported archive link or special file: ${entry.path}`,
          );
        if (seen.has(name)) throw new Error(`Duplicate archive path: ${name}`);
        seen.add(name);
      } catch (error) {
        invalid ??= error;
      }
    },
  });
  if (invalid) throw invalid;
  await mkdir(destination);
  try {
    await tar.x({
      file,
      cwd: destination,
      strict: true,
      noChmod: true,
      noMtime: true,
    });
  } catch (error) {
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

export async function inspectVSIX(file) {
  const entries = await readZip(file);
  const manifest = JSON.parse(
    entries.get('extension/package.json')?.toString() ?? '{}',
  );
  if (manifest.publisher !== 'ballerina' || manifest.name !== 'nutcracker')
    throw new Error('Expected ballerina.nutcracker VSIX');
  if (typeof manifest.browser !== 'string' || !manifest.browser)
    throw new Error(
      'VSIX requires a browser entry (desktop-only packages are not supported)',
    );
  const virtualWorkspaces = manifest.capabilities?.virtualWorkspaces;
  if (virtualWorkspaces === false || virtualWorkspaces?.supported === false) {
    throw new Error('VSIX is incompatible with the virtual workspace');
  }
  const browser = archivePath(manifest.browser);
  for (const path of new Set([browser, ...runtimeFiles])) {
    if (!entries.get('extension/' + path)?.length)
      throw new Error(`Missing packaged runtime asset: ${path}`);
  }
  for (const language of manifest.contributes?.languages ?? []) {
    if (
      language.configuration &&
      !entries.get('extension/' + archivePath(language.configuration))
    )
      throw new Error('Missing language configuration');
  }
  for (const grammar of manifest.contributes?.grammars ?? []) {
    if (!entries.get('extension/' + archivePath(grammar.path)))
      throw new Error('Missing grammar');
  }
  return { entries, manifest };
}

const buildAssets = [
  'package.json',
  'out/vs/workbench/workbench.web.main.internal.js',
  'out/vs/workbench/workbench.web.main.internal.css',
  'out/nls.messages.js',
  'out/vs/workbench/api/worker/extensionHostWorkerMain.js',
];
async function validateBuild(build) {
  for (const file of buildAssets) {
    if (!(await stat(join(build, file))).isFile())
      throw new Error(`Missing VS Code Web asset: ${file}`);
  }
  JSON.parse(await readFile(join(build, 'package.json'), 'utf8'));
}

function within(parent, child) {
  const path = relative(parent, child);
  return (
    path === '' ||
    (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
  );
}

async function rejectTreeLinks(path) {
  const { readdir } = await import('node:fs/promises');
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error(`Unsafe source symlink: ${path}`);
  if (info.isDirectory()) {
    let bytes = 0;
    for (const child of await readdir(path))
      bytes += await rejectTreeLinks(join(path, child));
    return bytes;
  }
  if (!info.isFile()) throw new Error(`Unsafe source special file: ${path}`);
  return info.size;
}

const siteMarker = '.nutcracker-site.json';
export async function assembleSite({
  build,
  vsix,
  stateDir = join(root, '.hosting'),
  output = join(stateDir, 'site'),
  signal,
  outputResetPolicy = 'auto',
}) {
  build = await realpath(build);
  vsix = await realpath(vsix);
  stateDir = resolve(stateDir);
  output = resolve(output);
  if (
    output !== join(stateDir, 'site') ||
    within(output, build) ||
    within(build, stateDir) ||
    within(output, vsix) ||
    within(output, root)
  )
    throw new Error('Unsafe output or source path');
  await noSymlinks(stateDir);
  await noSymlinks(output);
  if (!(await absent(output))) {
    if (
      JSON.parse(await readFile(join(output, siteMarker), 'utf8')).owner !==
      'nutcracker'
    )
      throw new Error('Unsafe unowned output');
  }
  await validateBuild(build);
  const { entries } = await inspectVSIX(vsix);
  const buildBytes = await rejectTreeLinks(build);
  await mkdir(stateDir, { recursive: true });
  const disk = await statfs(stateDir);
  const requiredBytes =
    buildBytes +
    [...entries.values()].reduce(
      (total, bytes) => total + (bytes?.length ?? 0),
      0,
    ) +
    1024 * 1024;
  if (disk.bavail * disk.bsize < requiredBytes) {
    const error = new Error(
      'ENOSPC: insufficient free disk space for host assembly',
    );
    error.code = 'ENOSPC';
    throw error;
  }
  const stage = await mkdtemp(join(stateDir, 'stage-'));
  const stagedSite = join(stage, 'site');
  const backup = join(stage, 'previous');
  let moved = false;
  try {
    await cp(build, stagedSite, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    });
    // Never inherit a registration or extension from a previously assembled source.
    await rm(join(stagedSite, 'additional-extensions'), {
      recursive: true,
      force: true,
    });
    const installed = join(
      stagedSite,
      'additional-extensions/ballerina.nutcracker',
    );
    for (const [name, content] of entries) {
      if (!name.startsWith('extension/')) continue;
      const target = join(installed, name.slice('extension/'.length));
      if (content === null) await mkdir(target, { recursive: true });
      else {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
    }
    const helper = join(
      stagedSite,
      'additional-extensions/ballerina.nutcracker-demo-workspace',
    );
    await mkdir(helper, { recursive: true });
    await cp(
      join(root, 'web/workspace-extension/package.json'),
      join(helper, 'package.json'),
    );
    await cp(
      join(root, 'dist/hosting/workspace-extension/extension.js'),
      join(helper, 'extension.js'),
    );
    await writeFile(
      join(stagedSite, 'additional-extensions/index.json'),
      JSON.stringify([
        {
          id: 'ballerina.nutcracker',
          path: 'additional-extensions/ballerina.nutcracker',
        },
        {
          id: 'ballerina.nutcracker-demo-workspace',
          path: 'additional-extensions/ballerina.nutcracker-demo-workspace',
        },
      ]),
    );
    for (const file of ['index.html', 'bootstrap.js'])
      await cp(join(root, 'web', file), join(stagedSite, file));
    await writeFile(
      join(stagedSite, siteMarker),
      JSON.stringify({ owner: 'nutcracker' }),
    );
    await validateBuild(stagedSite);
    await applyOutputReset({
      build,
      stage: stagedSite,
      policy: outputResetPolicy,
    });
    signal?.throwIfAborted();
    if (!(await absent(output))) {
      await rename(output, backup);
      moved = true;
    }
    try {
      await rename(stagedSite, output);
    } catch (error) {
      if (moved) await rename(backup, output);
      throw error;
    }
    return output;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function defaultDownload(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok)
    throw new Error(`VS Code download failed: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

export async function getBase({
  cacheDir = join(root, '.hosting/cache'),
  pin,
  download = defaultDownload,
  signal,
} = {}) {
  pin ??= JSON.parse(
    await readFile(join(root, 'config/vscode-web.json'), 'utf8'),
  );
  if (!/^[a-f0-9]{64}$/.test(pin.sha256))
    throw new Error('Invalid checksum pin');
  await noSymlinks(cacheDir);
  await mkdir(cacheDir, { recursive: true });
  const cached = join(cacheDir, pin.sha256);
  await noSymlinks(cached);
  if (!(await absent(cached))) {
    const marker = JSON.parse(
      await readFile(join(cached, 'verified.json'), 'utf8'),
    );
    if (marker.sha256 !== pin.sha256 || marker.commit !== pin.commit)
      throw new Error('Invalid cached base checksum marker');
    const build = join(cached, 'extracted/vscode-web');
    await validateBuild(build);
    return build;
  }
  const stage = await mkdtemp(join(cacheDir, 'download-'));
  try {
    const body = await download(pin.url, signal);
    if (createHash('sha256').update(body).digest('hex') !== pin.sha256)
      throw new Error('VS Code archive checksum mismatch');
    const archive = join(stage, 'base.tar.gz');
    await writeFile(archive, body);
    await extractTar(archive, join(stage, 'extracted'));
    const build = join(stage, 'extracted/vscode-web');
    await validateBuild(build);
    const manifest = JSON.parse(
      await readFile(join(build, 'package.json'), 'utf8'),
    );
    if (manifest.version !== pin.version)
      throw new Error('Unexpected VS Code Web version');
    await writeFile(
      join(stage, 'verified.json'),
      JSON.stringify({ sha256: pin.sha256, commit: pin.commit }),
    );
    await rename(stage, cached);
    return join(cached, 'extracted/vscode-web');
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function normalizeBasePath(path) {
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/.test(path))
    throw new Error(
      'Invalid base path: use / or path segments with letters, digits, underscores or hyphens',
    );
  return path.endsWith('/') ? path : path + '/';
}

const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export async function serveSite({
  site,
  port = 3000,
  basePath = '/',
  deferServing = false,
}) {
  let serving = !deferServing;
  basePath = normalizeBasePath(basePath);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('Invalid port');
  site = resolve(site);
  const server = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Cache-Control', 'no-store');
    // A bound port is not permission to read the output directory during startup.
    if (!serving) return response.writeHead(503).end('Nutcracker is starting');
    if (!['GET', 'HEAD'].includes(request.method))
      return response.writeHead(405).end();
    let path;
    try {
      path = decodeURIComponent(request.url.split('?')[0]);
    } catch {
      return response.writeHead(400).end();
    }
    if (
      path.includes('\\') ||
      path.includes('\0') ||
      path.split('/').some((part) => part === '..' || part === '.')
    )
      return response.writeHead(403).end();
    if (basePath !== '/' && path === basePath.slice(0, -1))
      return response.writeHead(302, { Location: basePath }).end();
    if (!path.startsWith(basePath)) return response.writeHead(404).end();
    let file = resolve(site, path.slice(basePath.length) || 'index.html');
    if (!within(site, file)) return response.writeHead(403).end();
    try {
      const canonicalSite = await realpath(site);
      file = await realpath(file);
      if (!within(canonicalSite, file)) return response.writeHead(403).end();
      if ((await stat(file)).isDirectory())
        file = await realpath(join(file, 'index.html'));
      if (!within(canonicalSite, file)) return response.writeHead(403).end();
      const info = await stat(file);
      if (!info.isFile()) return response.writeHead(404).end();
      response.writeHead(200, {
        'Content-Type': mime[extname(file)] ?? 'application/octet-stream',
        'Content-Length': info.size,
      });
      if (request.method === 'HEAD') return response.end();
      await pipeline(createReadStream(file), response);
    } catch (error) {
      if (!response.headersSent)
        response.writeHead(error.code === 'EACCES' ? 403 : 404).end();
      else response.destroy();
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    server.close();
    throw error;
  }
  const actualPort = server.address().port;
  return {
    server,
    port: actualPort,
    url: `http://localhost:${actualPort}${basePath}`,
    startServing: () => {
      serving = true;
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) =>
          error && error.code !== 'ERR_SERVER_NOT_RUNNING'
            ? reject(error)
            : resolve(),
        );
        server.closeAllConnections();
      }),
  };
}

export async function launch({
  build,
  vsix = join(root, 'dist/nutcracker.vsix'),
  stateDir = join(root, '.hosting'),
  port = 3000,
  basePath = '/',
  signal,
} = {}) {
  stateDir = resolve(stateDir);
  await noSymlinks(stateDir);
  await mkdir(stateDir, { recursive: true });
  const lock = join(stateDir, 'launch.lock');
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new Error(
        `Another launcher owns ${lock}. Stop it first (remove a stale lock only after verifying it is not running).`,
      );
    throw error;
  }
  let host;
  try {
    // Reserve the port before assembly so a port conflict cannot replace a working site.
    host = await serveSite({
      site: join(stateDir, 'site'),
      port,
      basePath,
      deferServing: true,
    });
    signal?.throwIfAborted();
    const outputResetPolicy = build ? 'auto' : 'required';
    build ??= await getBase({ signal });
    await assembleSite({ build, vsix, stateDir, signal, outputResetPolicy });
    signal?.throwIfAborted();
    host.startServing();
    const closeServer = host.close;
    let closing;
    host.close = () =>
      (closing ??= (async () => {
        try {
          await closeServer();
        } finally {
          await rm(lock, { recursive: true, force: true });
        }
      })());
    return host;
  } catch (error) {
    await host?.close();
    await rm(lock, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'vscode-build': { type: 'string' },
      vsix: { type: 'string' },
      port: { type: 'string', default: '3000' },
      'base-path': { type: 'string', default: '/' },
      'state-dir': { type: 'string' },
    },
  });
  const controller = new AbortController();
  let host;
  const stop = () => {
    controller.abort();
    void host?.close();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    host = await launch({
      build: values['vscode-build'],
      vsix: values.vsix,
      stateDir: values['state-dir'],
      port: Number(values.port),
      basePath: values['base-path'],
      signal: controller.signal,
    });
    if (controller.signal.aborted) await host.close();
    else {
      console.log(`Nutcracker ready: ${host.url}`);
      await new Promise((resolve) => host.server.once('close', resolve));
      await host.close();
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error) => {
    console.error(`Launcher: ${error.message}`);
    process.exitCode = 1;
  });
}
