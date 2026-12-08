import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';

export const outputResetManifest = '.nutcracker-host-derivative.json';
export const outputResetPin = Object.freeze({
  version: '1.145.3',
  commit: 'dcd3ad6e368fbe19d03f37054a40dbaf40d676f4',
  sha256: 'ed893aa1b12ec74b5a5a525f9743ba2b2bdb2f86ba02495687e8ff088e87b6fa',
  url: 'https://vscode.download.prss.microsoft.com/dbazure/download/stable/dcd3ad6e368fbe19d03f37054a40dbaf40d676f4/vscode-web.tar.gz',
  sourceFiles: Object.freeze({
    'package.json':
      '67675587dd6944eec485b553ed8d287b2344ff174b5e47090a08760df4cf7d7b',
    LICENSE: 'b30dc57b522e7b728e453d0683dbc82982614c609f26225493bb21bb8518493d',
  }),
  bundles: Object.freeze({
    'out/vs/workbench/workbench.web.main.internal.js':
      'd1459f29e4d8161d36b38fb58751e0eefccda3dc47d4a51daf464922817250ef',
    'out/vs/workbench/api/worker/extensionHostWorkerMain.js':
      'f3ed21b860917def8bb9f82c94e86808edceeaece110dddaa687a3c69750f876',
  }),
});

export const expectedOutputResetSha256 =
  'a86493360918e7bc853da4bddbd0525058413efeef1ecdcf50e5ee3f2978b339';

const restriction =
  'Local loopback testing only. Do not publish or deploy this modified branded Microsoft host. Source-built MIT terms do not authorize redistribution of the branded download.';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function verifyOutputResetInputs({
  pin,
  marker,
  archiveSha256,
  bundleSha256,
}) {
  for (const key of ['version', 'commit', 'sha256', 'url']) {
    if (pin?.[key] !== outputResetPin[key])
      throw new Error(`Output reset pin ${key} mismatch`);
  }
  if (
    marker?.commit !== outputResetPin.commit ||
    marker?.sha256 !== outputResetPin.sha256
  )
    throw new Error('Output reset source revision/archive marker mismatch');
  if (archiveSha256 !== outputResetPin.sha256)
    throw new Error('Output reset archive checksum mismatch');
  for (const [path, expected] of Object.entries(outputResetPin.bundles)) {
    if (bundleSha256?.[path] !== expected)
      throw new Error(`Output reset input bundle checksum mismatch: ${path}`);
  }
}

export function verifyOutputResetOutput(corrected) {
  const actual = digest(corrected);
  if (actual !== expectedOutputResetSha256)
    throw new Error('Output reset output bundle checksum mismatch');
  return actual;
}

function within(parent, child) {
  const path = relative(parent, child);
  return (
    path === '' ||
    (!path.startsWith('..' + sep) && path !== '..' && !isAbsolute(path))
  );
}

async function optionalJSON(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

async function checkedBytes(root, path) {
  const file = join(root, path);
  if (!(await lstat(file)).isFile() || !within(root, await realpath(file)))
    throw new Error(`Unsafe host correction file: ${file}`);
  return readFile(file);
}

async function atomicWrite(path, bytes) {
  const temporary = path + '.nutcracker-reset-tmp';
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

// Only the disposable assembly copy may be modified. The verified archive,
// extracted cache and approved source reference are always read-only inputs.
export async function applyOutputReset({ build, stage, policy = 'auto' }) {
  if (!['auto', 'required'].includes(policy))
    throw new Error('Invalid output reset policy');
  build = await realpath(build);
  const requestedStage = resolve(stage);
  stage = await realpath(stage);
  if (stage !== requestedStage || within(build, stage) || within(stage, build))
    throw new Error('Host correction requires a separate disposable stage');
  const cache = dirname(dirname(build));
  const marker = await optionalJSON(join(cache, 'verified.json'));
  // A damaged/unknown cache is not a custom-host escape hatch, even when
  // supplied through --vscode-build. Only independent custom inputs are unpatched.
  const official =
    marker !== undefined || basename(dirname(build)) === 'extracted';
  if ((!official && policy === 'required') || (official && !marker))
    throw new Error(
      'Pinned official host provenance is required for output reset',
    );
  const input = {},
    bundleSha256 = {};
  for (const path of Object.keys(outputResetPin.bundles)) {
    input[path] = await checkedBytes(build, path);
    bundleSha256[path] = digest(input[path]);
    if (digest(await checkedBytes(stage, path)) !== bundleSha256[path])
      throw new Error(`Output reset stage/input bundle mismatch: ${path}`);
  }
  const provenance = {
    schemaVersion: 1,
    correction: 'ticket137-resource-scoped-output-reset-v1',
    status: official ? 'corrected' : 'unpatched-custom',
    restriction,
    source: official
      ? { version: outputResetPin.version, revision: outputResetPin.commit }
      : null,
    archive: null,
    bundles: Object.fromEntries(
      Object.entries(bundleSha256).map(([path, sha256]) => [
        path,
        { inputSha256: sha256, outputSha256: sha256 },
      ]),
    ),
    extensionRuntimeVerification:
      'Separate VSIX runtime-byte verification; not established by this manifest.',
  };
  if (official) {
    const pin = JSON.parse(
      await readFile(
        new URL('../config/vscode-web.json', import.meta.url),
        'utf8',
      ),
    );
    // Check marker/revision and bundle hashes before reading a potentially
    // missing or untrusted cache archive; all validation still precedes writes.
    verifyOutputResetInputs({
      pin,
      marker,
      archiveSha256: marker?.sha256,
      bundleSha256,
    });
    const archive = join(cache, 'base.tar.gz');
    if (
      !(await lstat(archive)).isFile() ||
      !within(cache, await realpath(archive))
    )
      throw new Error('Unsafe host correction archive');
    const archiveSha256 = await fileHash(archive);
    verifyOutputResetInputs({ pin, marker, archiveSha256, bundleSha256 });
    provenance.sourceFiles = {};
    for (const [path, expected] of Object.entries(outputResetPin.sourceFiles)) {
      const original = await checkedBytes(build, path);
      const sha256 = digest(original);
      if (
        sha256 !== expected ||
        !original.equals(await checkedBytes(stage, path))
      )
        throw new Error(`Output reset source file checksum mismatch: ${path}`);
      provenance.sourceFiles[path] = {
        inputSha256: sha256,
        outputSha256: sha256,
      };
    }
    provenance.notices = { LICENSE: provenance.sourceFiles.LICENSE };
    provenance.archive = { url: outputResetPin.url, sha256: archiveSha256 };
    provenance.transform = {
      assemblySha256: await fileHash(new URL(import.meta.url)),
      runtimeSha256: await fileHash(
        new URL('./vscode-output-reset-runtime.mjs', import.meta.url),
      ),
    };
    const { transformWorkbench } =
      await import('./vscode-output-reset-runtime.mjs');
    const path = Object.keys(outputResetPin.bundles)[0];
    // The transformer itself rejects missing or nonunique anchors before writes.
    const corrected = transformWorkbench(input[path].toString('utf8'));
    if (
      typeof corrected !== 'string' ||
      corrected === input[path].toString('utf8')
    )
      throw new Error(
        'Output reset transform did not produce a corrected bundle',
      );
    provenance.bundles[path].outputSha256 = verifyOutputResetOutput(corrected);
    await atomicWrite(join(stage, path), corrected);
  }
  await atomicWrite(
    join(stage, outputResetManifest),
    JSON.stringify(provenance, null, 2) + '\n',
  );
  return provenance;
}
