import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  writeFile,
  rm,
  symlink,
  stat,
} from 'node:fs/promises';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, gzipSync } from 'node:zlib';
import { Header } from 'tar';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url);

// Host derivative verification is deliberately separate from VSIX runtime bytes.
test('output correction requires the exact revision, archive and both bundle hashes', async () => {
  const { outputResetPin, verifyOutputResetInputs } =
    await import('../../scripts/vscode-output-reset.mjs');
  const valid = {
    pin: outputResetPin,
    marker: { commit: outputResetPin.commit, sha256: outputResetPin.sha256 },
    archiveSha256: outputResetPin.sha256,
    bundleSha256: { ...outputResetPin.bundles },
  };
  assert.doesNotThrow(() => verifyOutputResetInputs(valid));
  for (const invalid of [
    ...['version', 'commit', 'sha256', 'url'].map((key) => ({
      ...valid,
      pin: { ...outputResetPin, [key]: 'unknown' },
    })),
    { ...valid, marker: { ...valid.marker, commit: 'unknown' } },
    { ...valid, marker: { ...valid.marker, sha256: '0'.repeat(64) } },
    { ...valid, archiveSha256: '0'.repeat(64) },
    ...Object.keys(outputResetPin.bundles).map((path) => ({
      ...valid,
      bundleSha256: { ...valid.bundleSha256, [path]: '0'.repeat(64) },
    })),
  ])
    assert.throws(() => verifyOutputResetInputs(invalid), /mismatch/i);
});

test('corrected output must match the independently verified pinned derivative hash', async () => {
  const { expectedOutputResetSha256, verifyOutputResetOutput } =
    await import('../../scripts/vscode-output-reset.mjs');
  assert.equal(
    expectedOutputResetSha256,
    'a86493360918e7bc853da4bddbd0525058413efeef1ecdcf50e5ee3f2978b339',
  );
  for (const incorrect of [
    '',
    'unverified corrected bundle',
    Buffer.from('altered😀'),
  ]) {
    assert.throws(
      () => verifyOutputResetOutput(incorrect),
      /output bundle checksum mismatch/i,
    );
  }
});

test('custom hosts remain explicitly unpatched and required official provenance fails closed', async (t) => {
  const { applyOutputReset, outputResetManifest } =
    await import('../../scripts/vscode-output-reset.mjs');
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(join(build, 'LICENSE'), 'original license');
  await writeFile(vsix, zip(vsixEntries()));
  const site = await assembleSite({ build, vsix, stateDir });
  const provenance = JSON.parse(
    await readFile(join(site, outputResetManifest)),
  );
  assert.equal(provenance.schemaVersion, 1);
  assert.equal(provenance.status, 'unpatched-custom');
  assert.equal(provenance.archive, null);
  assert.equal(provenance.source, null);
  for (const record of Object.values(provenance.bundles)) {
    assert.equal(record.inputSha256, record.outputSha256);
    assert.match(record.inputSha256, /^[a-f0-9]{64}$/);
  }
  assert.match(provenance.restriction, /local loopback/i);
  assert.equal(
    await readFile(join(site, 'LICENSE'), 'utf8'),
    'original license',
  );
  assert.equal(
    await readFile(
      join(build, 'out/vs/workbench/workbench.web.main.internal.js'),
      'utf8',
    ),
    'base',
  );
  await assert.rejects(stat(join(build, outputResetManifest)), {
    code: 'ENOENT',
  });
  await writeFile(join(site, 'sentinel'), 'working');
  await assert.rejects(
    assembleSite({ build, vsix, stateDir, outputResetPolicy: 'required' }),
    /provenance/i,
  );
  assert.equal(await readFile(join(site, 'sentinel'), 'utf8'), 'working');
  assert.deepEqual(await readdir(stateDir), ['site']);
  await assert.rejects(applyOutputReset({ build, stage: build }), /stage/i);
});

test('a claimed official host with altered archive or bundle cannot replace an old site', async (t) => {
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const { outputResetPin, outputResetManifest } =
    await import('../../scripts/vscode-output-reset.mjs');
  const dir = await temporary(t),
    cached = join(dir, 'cache'),
    build = join(cached, 'extracted/vscode-web'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  const custom = join(dir, 'custom');
  await fakeBuild(custom);
  const site = await assembleSite({ build: custom, vsix, stateDir });
  await writeFile(join(site, 'sentinel'), 'working');
  await writeFile(
    join(cached, 'verified.json'),
    JSON.stringify({
      commit: outputResetPin.commit,
      sha256: outputResetPin.sha256,
    }),
  );
  await writeFile(join(cached, 'base.tar.gz'), 'altered archive');
  await assert.rejects(assembleSite({ build, vsix, stateDir }), /mismatch/i);
  assert.equal(await readFile(join(site, 'sentinel'), 'utf8'), 'working');
  assert.equal(
    await readFile(join(cached, 'base.tar.gz'), 'utf8'),
    'altered archive',
  );
  assert.equal(
    await readFile(
      join(build, 'out/vs/workbench/workbench.web.main.internal.js'),
      'utf8',
    ),
    'base',
  );
  await assert.rejects(stat(join(build, outputResetManifest)), {
    code: 'ENOENT',
  });
  assert.deepEqual(await readdir(stateDir), ['site']);
});

test('unknown or missing official-cache provenance never falls back to a custom host', async (t) => {
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    cached = join(dir, 'cache'),
    build = join(cached, 'extracted/vscode-web'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  for (const marker of [
    undefined,
    { commit: 'unknown', sha256: '0'.repeat(64) },
  ]) {
    if (marker)
      await writeFile(join(cached, 'verified.json'), JSON.stringify(marker));
    await assert.rejects(
      assembleSite({ build, vsix, stateDir }),
      /provenance|mismatch/i,
    );
    assert.deepEqual(await readdir(stateDir), []);
    assert.equal(
      await readFile(
        join(build, 'out/vs/workbench/workbench.web.main.internal.js'),
        'utf8',
      ),
      'base',
    );
  }
});

test('staged bundle tampering is rejected before writing provenance or touching originals', async (t) => {
  const { applyOutputReset, outputResetManifest } =
    await import('../../scripts/vscode-output-reset.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    stage = join(dir, 'stage');
  await fakeBuild(build);
  await fakeBuild(stage);
  const bundle = 'out/vs/workbench/workbench.web.main.internal.js';
  await writeFile(join(stage, bundle), 'changed');
  await assert.rejects(
    applyOutputReset({ build, stage }),
    /stage\/input bundle mismatch/,
  );
  assert.equal(await readFile(join(build, bundle), 'utf8'), 'base');
  assert.equal(await readFile(join(stage, bundle), 'utf8'), 'changed');
  await assert.rejects(stat(join(stage, outputResetManifest)), {
    code: 'ENOENT',
  });
});

test('missing and duplicated workbench anchors reject before any output can be accepted', async () => {
  const { transformWorkbench } =
    await import('../../scripts/vscode-output-reset-runtime.mjs');
  const anchor = 'c=A.revive(t);return fe.as(SI.OutputChannels)';
  for (const source of ['', anchor + anchor, anchor]) {
    assert.throws(() => transformWorkbench(source), /anchor is not unique/);
  }
});

test('available pinned official cache produces only a staged derivative with verifiable provenance', async (t) => {
  const { outputResetPin, outputResetManifest } =
    await import('../../scripts/vscode-output-reset.mjs');
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const { transformWorkbench } =
    await import('../../scripts/vscode-output-reset-runtime.mjs');
  const { createHash } = await import('node:crypto');
  const build = new URL(
    `.hosting/cache/${outputResetPin.sha256}/extracted/vscode-web/`,
    root,
  );
  try {
    await stat(build);
  } catch (error) {
    if (error.code === 'ENOENT')
      return t.skip('optional exact official cache is unavailable');
    throw error;
  }
  const dir = await temporary(t),
    vsix = join(dir, 'nutcracker.vsix');
  await writeFile(vsix, zip(vsixEntries()));
  const sourceBytes = new Map();
  for (const path of Object.keys(outputResetPin.bundles)) {
    sourceBytes.set(path, await readFile(new URL(path, build)));
  }
  const workbench = [...sourceBytes.keys()][0];
  assert.throws(
    () => transformWorkbench(sourceBytes.get(workbench).toString().repeat(2)),
    /anchor/i,
  );
  const site = await assembleSite({
    build: await realpath(build),
    vsix,
    stateDir: join(dir, 'host'),
  });
  const provenance = JSON.parse(
    await readFile(join(site, outputResetManifest)),
  );
  assert.equal(provenance.status, 'corrected');
  assert.equal(provenance.source.revision, outputResetPin.commit);
  assert.equal(provenance.archive.sha256, outputResetPin.sha256);
  assert.match(provenance.restriction, /do not publish or deploy/i);
  for (const [path, before] of sourceBytes) {
    const after = await readFile(join(site, path));
    assert.deepEqual(await readFile(new URL(path, build)), before);
    assert.equal(
      provenance.bundles[path].inputSha256,
      outputResetPin.bundles[path],
    );
    assert.equal(
      provenance.bundles[path].outputSha256,
      createHash('sha256').update(after).digest('hex'),
    );
    if (path === workbench) assert.notDeepEqual(after, before);
    else assert.deepEqual(after, before);
  }
  assert.deepEqual(
    await readFile(join(site, 'LICENSE')),
    await readFile(new URL('LICENSE', build)),
  );
  await assert.rejects(stat(new URL(outputResetManifest, build)), {
    code: 'ENOENT',
  });
});

async function temporary(t) {
  const path = await realpath(
    await mkdtemp(join(tmpdir(), 'nutcracker-unit-')),
  );
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

// Build real stored ZIPs, including deliberately invalid names and Unix links.
function zip(entries) {
  const local = [],
    central = [];
  let offset = 0;
  for (const [name, text, mode = 0o100644] of entries) {
    const filename = Buffer.from(name),
      body = Buffer.from(text);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(body), 14);
    header.writeUInt32LE(body.length, 18);
    header.writeUInt32LE(body.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, body);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    header.copy(record, 6, 4, 30);
    record.writeUInt32LE((mode * 65536) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, filename);
    offset += header.length + filename.length + body.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function tarball(entries) {
  const blocks = [];
  for (const [path, text = '', type = 'File', linkpath = ''] of entries) {
    const content = Buffer.from(text);
    const header = new Header({
      path,
      type,
      linkpath,
      size: content.length,
      mode: 0o644,
    });
    const block = Buffer.alloc(512);
    header.encode(block);
    blocks.push(
      block,
      content,
      Buffer.alloc((512 - (content.length % 512)) % 512),
    );
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const runtime = [
  'dist/web/extension.js',
  'dist/web/worker.js',
  'dist/web/runnerWorker.js',
  'dist/ballerina-ls.wasm',
  'dist/ballerina-runner.wasm',
  'language-configuration.json',
  'syntaxes/ballerina.tmLanguage',
];
function vsixEntries(overrides = {}) {
  return [
    [
      'extension/package.json',
      JSON.stringify({
        name: 'nutcracker',
        publisher: 'ballerina',
        browser: './dist/web/extension.js',
        ...overrides,
      }),
    ],
    ...runtime.map((path) => ['extension/' + path, 'runtime']),
  ];
}

async function fakeBuild(path) {
  await mkdir(join(path, 'out/vs/workbench/api/worker'), { recursive: true });
  for (const file of [
    'package.json',
    'out/vs/workbench/workbench.web.main.internal.js',
    'out/vs/workbench/workbench.web.main.internal.css',
    'out/nls.messages.js',
    'out/vs/workbench/api/worker/extensionHostWorkerMain.js',
  ]) {
    await writeFile(
      join(path, file),
      file === 'package.json' ? JSON.stringify({ version: '1.145.3' }) : 'base',
    );
  }
}

test('package metadata and deny-all selection describe a licensed web-only VSIX', async () => {
  const manifest = JSON.parse(await readFile(new URL('package.json', root)));
  assert.equal(manifest.license, 'Apache-2.0');
  assert.equal(
    manifest.repository.url,
    'https://github.com/nipunayf/ballerina-nutcracker-tools.git',
  );
  assert.equal(manifest.main, undefined);
  assert.equal(manifest.devDependencies['@vscode/vsce'], '3.7.1');
  assert.equal(manifest.devDependencies['@playwright/test'], '1.65.0');
  assert.equal(manifest.files, undefined);
  const selection = await readFile(new URL('.vscodeignore', root), 'utf8');
  assert.equal(selection.split('\n')[0], '**');
  assert(!selection.includes('!dist/wasm_exec.js'));
  for (const file of ['LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md']) {
    assert((await readFile(new URL(file, root), 'utf8')).length > 100);
  }
});

test('archives reject traversal, absolute names and links before any extraction', async (t) => {
  const { readZip, extractTar } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t);
  for (const name of [
    '../outside',
    '/absolute',
    'C:/absolute',
    'safe/../../outside',
    'safe\\..\\outside',
  ]) {
    const archive = join(dir, 'bad.zip');
    await writeFile(archive, zip([[name, 'bad']]));
    await assert.rejects(readZip(archive), /path|absolute|invalid|unsafe/i);
    await writeFile(
      join(dir, 'bad.tar.gz'),
      tarball([
        ['safe', 'ok'],
        [name, 'bad'],
      ]),
    );
    const dest = join(dir, 'extract');
    await assert.rejects(
      extractTar(join(dir, 'bad.tar.gz'), dest),
      /path|absolute|invalid|unsafe/i,
    );
    await assert.rejects(stat(dest), { code: 'ENOENT' });
  }
  for (const type of ['SymbolicLink', 'Link']) {
    await writeFile(
      join(dir, 'bad.tar.gz'),
      tarball([
        ['safe', 'ok'],
        ['link', '', type, '../outside'],
      ]),
    );
    await assert.rejects(
      extractTar(join(dir, 'bad.tar.gz'), join(dir, 'extract')),
      /link/i,
    );
  }
  await writeFile(
    join(dir, 'bad.zip'),
    zip([['link', '../outside', 0o120777]]),
  );
  await assert.rejects(readZip(join(dir, 'bad.zip')), /link/i);
  assert.deepEqual(await readdir(dir), ['bad.tar.gz', 'bad.zip']);
});

test('VSIX validation rejects desktop-only and incomplete browser packages', async (t) => {
  const { inspectVSIX } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    file = join(dir, 'extension.vsix');
  await writeFile(
    file,
    zip(vsixEntries({ browser: undefined, main: './extension.js' })),
  );
  await assert.rejects(inspectVSIX(file), /browser/i);
  await writeFile(
    file,
    zip(vsixEntries().filter(([name]) => !name.endsWith('worker.js'))),
  );
  await assert.rejects(inspectVSIX(file), /worker.js/);
  await writeFile(file, zip(vsixEntries({ browser: '../escape.js' })));
  await assert.rejects(inspectVSIX(file), /path|browser/i);
  for (const asset of ['runnerWorker.js', 'ballerina-runner.wasm']) {
    await writeFile(
      file,
      zip(vsixEntries().filter(([name]) => !name.endsWith(asset))),
    );
    await assert.rejects(inspectVSIX(file), /runner/);
  }
  await writeFile(file, zip(vsixEntries()));
  assert.equal((await inspectVSIX(file)).manifest.name, 'nutcracker');
});

test('virtual-workspace-incompatible VSIX files cannot replace a working site', async (t) => {
  const { assembleSite, inspectVSIX } =
    await import('../../scripts/launch.mjs');
  for (const virtualWorkspaces of [false, { supported: false }]) {
    await t.test(JSON.stringify(virtualWorkspaces), async (t) => {
      const dir = await temporary(t),
        build = join(dir, 'base'),
        vsix = join(dir, 'nutcracker.vsix'),
        stateDir = join(dir, 'host');
      await fakeBuild(build);
      await writeFile(vsix, zip(vsixEntries()));
      const site = await assembleSite({ build, vsix, stateDir });
      await writeFile(join(site, 'sentinel'), 'working site');
      await writeFile(
        vsix,
        zip(vsixEntries({ capabilities: { virtualWorkspaces } })),
      );
      await assert.rejects(inspectVSIX(vsix), /virtual.workspace/i);
      await assert.rejects(
        assembleSite({ build, vsix, stateDir }),
        /virtual.workspace/i,
      );
      assert.equal(
        await readFile(join(site, 'sentinel'), 'utf8'),
        'working site',
      );
      assert.deepEqual(await readdir(stateDir), ['site']);
    });
  }
  const dir = await temporary(t),
    vsix = join(dir, 'supported.vsix');
  for (const virtualWorkspaces of [
    undefined,
    true,
    { supported: true },
    { supported: 'limited' },
  ]) {
    await writeFile(
      vsix,
      zip(vsixEntries({ capabilities: { virtualWorkspaces } })),
    );
    await inspectVSIX(vsix);
  }
});

test('staged assembly preserves sources and old sites; reinstall registers each ID once', async (t) => {
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  const site = await assembleSite({ build, vsix, stateDir });
  assert.equal(
    await readFile(join(build, 'out/nls.messages.js'), 'utf8'),
    'base',
  );
  await writeFile(join(site, 'sentinel'), 'old site');
  await writeFile(
    vsix,
    zip(vsixEntries({ browser: undefined, main: 'desktop.js' })),
  );
  await assert.rejects(assembleSite({ build, vsix, stateDir }), /browser/);
  assert.equal(await readFile(join(site, 'sentinel'), 'utf8'), 'old site');
  await writeFile(
    vsix,
    zip(vsixEntries().filter(([name]) => !name.endsWith('worker.js'))),
  );
  await assert.rejects(assembleSite({ build, vsix, stateDir }), /worker/);
  assert.equal(await readFile(join(site, 'sentinel'), 'utf8'), 'old site');
  for (const entries of [
    [...vsixEntries(), ['extension/../../outside', 'escape']],
    [
      ...vsixEntries(),
      ['extension/dist', 'file conflicts with runtime directory'],
    ],
  ]) {
    await writeFile(vsix, zip(entries));
    await assert.rejects(assembleSite({ build, vsix, stateDir }));
    assert.equal(await readFile(join(site, 'sentinel'), 'utf8'), 'old site');
    assert(
      !(await readdir(stateDir)).some((name) => name.startsWith('stage-')),
    );
    await assert.rejects(stat(join(dir, 'outside')), { code: 'ENOENT' });
  }
  await writeFile(vsix, zip(vsixEntries()));
  await assembleSite({ build, vsix, stateDir });
  const index = JSON.parse(
    await readFile(join(site, 'additional-extensions/index.json')),
  );
  assert.deepEqual(index.map((entry) => entry.id).sort(), [
    'ballerina.nutcracker',
    'ballerina.nutcracker-demo-workspace',
  ]);
  assert.equal(new Set(index.map((entry) => entry.id)).size, index.length);
  assert.equal(
    (await readdir(stateDir)).filter((name) => name.startsWith('stage-'))
      .length,
    0,
  );
});

test('final rename failure rolls back the old site and removes the disposable stage', async (t) => {
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  const site = await assembleSite({ build, vsix, stateDir });
  await writeFile(join(site, 'sentinel'), 'working');
  const original = fs.rename;
  const fail = t.mock.method(fs, 'rename', async (from, to) => {
    if (from.endsWith('/site') && from !== site && to === site)
      throw Object.assign(new Error('injected final rename failure'), {
        code: 'EIO',
      });
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      assembleSite({ build, vsix, stateDir }),
      /injected final rename/,
    );
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(join(site, 'sentinel'), 'utf8'), 'working');
  assert.deepEqual(await readdir(stateDir), ['site']);
});

test('insufficient disk space fails assembly without deleting unrelated artifacts', async (t) => {
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  await mkdir(stateDir);
  await writeFile(join(stateDir, 'unrelated'), 'keep');
  const fail = t.mock.method(fs, 'statfs', async () => ({
    bavail: 0,
    bsize: 4096,
  }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(assembleSite({ build, vsix, stateDir }), {
      code: 'ENOSPC',
    });
  } finally {
    fail.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(join(stateDir, 'unrelated'), 'utf8'), 'keep');
  assert.deepEqual(await readdir(stateDir), ['unrelated']);
});

test('an incomplete VS Code worker build cannot replace the old site', async (t) => {
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  const site = await assembleSite({ build, vsix, stateDir });
  await writeFile(join(site, 'sentinel'), 'working');
  await rm(join(build, 'out/vs/workbench/api/worker'), {
    recursive: true,
    force: true,
  });
  await assert.rejects(
    assembleSite({ build, vsix, stateDir }),
    /extensionHostWorkerMain/,
  );
  assert.equal(await readFile(join(site, 'sentinel'), 'utf8'), 'working');
});

test('unsafe output and source symlinks are rejected without modifying external files', async (t) => {
  const { assembleSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  await assert.rejects(
    assembleSite({ build, vsix, stateDir, output: build }),
    /output|unsafe/i,
  );
  await assert.rejects(
    assembleSite({ build, vsix, stateDir: build }),
    /source|unsafe/i,
  );
  await mkdir(stateDir);
  await symlink(build, join(stateDir, 'site'));
  await assert.rejects(
    assembleSite({ build, vsix, stateDir }),
    /symlink|unsafe/i,
  );
  await rm(join(stateDir, 'site'));
  await symlink(vsix, join(build, 'link'));
  await assert.rejects(
    assembleSite({ build, vsix, stateDir }),
    /symlink|link/i,
  );
  assert.equal(
    await readFile(join(build, 'out/nls.messages.js'), 'utf8'),
    'base',
  );
});

test('packaging rejects unexpected or missing selected files and normalized VSIX metadata', async () => {
  const { checkSelectedFiles } = await import('../../scripts/package.mjs');
  const selected = [
    'package.json',
    'README.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    ...runtime,
  ];
  assert.doesNotThrow(() => checkSelectedFiles(selected));
  assert.doesNotThrow(() =>
    checkSelectedFiles(
      selected.map((path) =>
        path === 'README.md'
          ? 'readme.md'
          : path === 'LICENSE'
            ? 'LICENSE.txt'
            : path,
      ),
    ),
  );
  assert.throws(
    () => checkSelectedFiles([...selected, 'dist/wasm_exec.js']),
    /Unexpected/,
  );
  assert.throws(
    () =>
      checkSelectedFiles(
        selected.filter((path) => !path.endsWith('worker.js')),
      ),
    /Missing/,
  );
});

test('packaging compares every runtime byte, rejecting same-length stale VSIX assets', async (t) => {
  const { checkRuntimeBytes } = await import('../../scripts/package.mjs');
  const { readZip } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    vsix = join(dir, 'nutcracker.vsix');
  const current = runtime.map((path, index) => [
    'extension/' + path,
    Buffer.from([0, index, 128, 255]),
  ]);
  for (const [name, bytes] of current) {
    const path = join(dir, name.slice('extension/'.length));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
  await writeFile(vsix, zip(current));
  await checkRuntimeBytes(await readZip(vsix), dir);
  for (const changed of runtime) {
    const stale = current.map(([name, bytes]) => [
      name,
      name === 'extension/' + changed ? Buffer.from([0, 99, 128, 255]) : bytes,
    ]);
    await writeFile(vsix, zip(stale));
    await assert.rejects(checkRuntimeBytes(await readZip(vsix), dir), (error) =>
      error.message.includes(changed),
    );
  }
});

function getRaw(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path }, (response) => {
      const body = [];
      response.on('data', (chunk) => body.push(chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          text: Buffer.concat(body).toString(),
        }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

test('static serving is loopback-only, prefix-aware, CORS-enabled and traversal-safe', async (t) => {
  const { serveSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    site = join(dir, 'site');
  await mkdir(site);
  await writeFile(join(site, 'index.html'), 'editor');
  await writeFile(join(site, 'worker.js'), 'worker');
  await writeFile(join(site, 'server.wasm'), 'wasm');
  await writeFile(join(dir, 'secret'), 'external');
  await symlink(join(dir, 'secret'), join(site, 'link'));
  for (const basePath of ['/', '/vscode-web/']) {
    const host = await serveSite({ site, port: 0, basePath });
    try {
      assert.equal(host.server.address().address, '127.0.0.1');
      assert.equal(host.url, `http://localhost:${host.port}${basePath}`);
      assert.equal((await getRaw(host.port, basePath)).text, 'editor');
      assert.match(
        (await getRaw(host.port, basePath + 'worker.js')).headers[
          'content-type'
        ],
        /javascript/,
      );
      const wasm = await getRaw(host.port, basePath + 'server.wasm');
      assert.equal(wasm.headers['content-type'], 'application/wasm');
      assert.equal(wasm.headers['access-control-allow-origin'], '*');
      assert.equal(wasm.headers['access-control-allow-credentials'], undefined);
      for (const path of [
        '../secret',
        '%2e%2e/secret',
        '..%2fsecret',
        '%2f..%2fsecret',
        'link',
        '%ZZ',
      ]) {
        assert(
          [400, 403, 404].includes(
            (await getRaw(host.port, basePath + path)).status,
          ),
          path,
        );
      }
      if (basePath !== '/')
        assert.equal((await getRaw(host.port, '/worker.js')).status, 404);
      await assert.rejects(serveSite({ site, port: host.port, basePath }), {
        code: 'EADDRINUSE',
      });
      assert.equal((await getRaw(host.port, basePath)).status, 200);
    } finally {
      await host.close();
    }
    const again = await serveSite({ site, port: host.port, basePath });
    await again.close();
  }
  for (const basePath of ['/../escape', '//host/', '/bad?query', '/bad\\path'])
    await assert.rejects(serveSite({ site, port: 0, basePath }), /base path/i);
});

test('delayed startup never serves symlink targets or unowned files before assembly', async (t) => {
  const { launch, serveSite } = await import('../../scripts/launch.mjs');
  for (const kind of ['symlink', 'unowned', 'valid']) {
    await t.test(kind, async (t) => {
      const dir = await temporary(t),
        build = join(dir, 'base'),
        vsix = join(dir, 'nutcracker.vsix'),
        stateDir = join(dir, 'host'),
        external = join(dir, 'external');
      await fakeBuild(build);
      await writeFile(vsix, zip(vsixEntries()));
      await mkdir(stateDir);
      await mkdir(external);
      await writeFile(
        join(external, 'secret.txt'),
        'private external contents',
      );
      if (kind === 'symlink') await symlink(external, join(stateDir, 'site'));
      if (kind === 'unowned') {
        await mkdir(join(stateDir, 'site'));
        await writeFile(
          join(stateDir, 'site/secret.txt'),
          'private unowned contents',
        );
      }
      const reservation = await serveSite({ site: build, port: 0 });
      const port = reservation.port;
      await reservation.close();
      const entered = Promise.withResolvers(),
        resume = Promise.withResolvers();
      const original = fs.realpath;
      // Hold startup before output validation, while the selected port is reserved.
      const delayed = t.mock.method(fs, 'realpath', async (...args) => {
        if (args[0] === build) {
          entered.resolve();
          await resume.promise;
        }
        return original(...args);
      });
      syncBuiltinESMExports();
      const starting = launch({
        build,
        vsix,
        stateDir,
        port,
        basePath: '/vscode-web/',
      }).then(
        (host) => ({ host }),
        (error) => ({ error }),
      );
      let response, result;
      try {
        await entered.promise;
        response = await getRaw(port, '/vscode-web/secret.txt');
      } finally {
        resume.resolve();
        result = await starting;
        delayed.mock.restore();
        syncBuiltinESMExports();
        if (result.host) {
          assert.equal((await getRaw(port, '/vscode-web/')).status, 200);
          await result.host.close();
        }
      }
      assert.equal(response.status, 503);
      assert(!response.text.includes('private'));
      if (kind !== 'valid')
        assert(result.error, 'unsafe output must fail assembly');
      else assert(result.host, 'validated site must become available');
      assert.equal(
        await readFile(join(external, 'secret.txt'), 'utf8'),
        'private external contents',
      );
      assert(
        !(await readdir(stateDir)).some((name) =>
          /stage-|launch.lock/.test(name),
        ),
      );
      const again = await serveSite({ site: build, port });
      await again.close();
    });
  }
});

test('launcher releases ports on SIGINT/SIGTERM and cleans failed-start staging', async (t) => {
  const { launch, serveSite } = await import('../../scripts/launch.mjs');
  const dir = await temporary(t),
    build = join(dir, 'base'),
    vsix = join(dir, 'nutcracker.vsix'),
    stateDir = join(dir, 'host');
  await fakeBuild(build);
  await writeFile(vsix, zip(vsixEntries()));
  const occupied = await serveSite({ site: build, port: 0 });
  try {
    await assert.rejects(
      launch({ build, vsix, stateDir, port: occupied.port }),
      { code: 'EADDRINUSE' },
    );
    assert(
      !(await readdir(stateDir)).some((name) =>
        /stage-|launch.lock/.test(name),
      ),
    );
    assert.equal((await getRaw(occupied.port, '/package.json')).status, 200);
  } finally {
    await occupied.close();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const child = spawn(
      process.execPath,
      [
        'scripts/launch.mjs',
        '--vscode-build',
        build,
        '--vsix',
        vsix,
        '--port',
        '0',
        '--state-dir',
        stateDir,
        '--base-path',
        '/vscode-web/',
      ],
      {
        cwd: new URL('../../', import.meta.url),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    let output = '',
      errors = '';
    child.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    const url = await new Promise((resolve, reject) => {
      child.stdout.on('data', (chunk) => {
        output += chunk;
        const match = output.match(/http:\/\/localhost:\d+\/vscode-web\//);
        if (match) resolve(match[0]);
      });
      child.once('exit', (code) =>
        reject(new Error(`Launcher exited ${code}: ${errors}`)),
      );
      child.once('error', reject);
    });
    const port = Number(new URL(url).port);
    assert.equal((await getRaw(port, '/vscode-web/')).status, 200);
    const exited = once(child, 'exit');
    child.kill(signal);
    assert.deepEqual(await exited, [0, null]);
    assert(
      !(await readdir(stateDir)).some((name) =>
        /stage-|launch.lock/.test(name),
      ),
    );
    const again = await serveSite({ site: build, port });
    await again.close();
  }
});

test('checksum-keyed base cache verifies downloads and reuses an unchanged base', async (t) => {
  const { getBase } = await import('../../scripts/launch.mjs');
  const { createHash } = await import('node:crypto');
  const dir = await temporary(t);
  const archive = tarball([
    ['vscode-web/package.json', '{"version":"1.145.3"}'],
    ...[
      'out/vs/workbench/workbench.web.main.internal.js',
      'out/vs/workbench/workbench.web.main.internal.css',
      'out/nls.messages.js',
      'out/vs/workbench/api/worker/extensionHostWorkerMain.js',
    ].map((path) => ['vscode-web/' + path, 'base']),
  ]);
  const pin = {
    commit: 'test-commit',
    version: '1.145.3',
    sha256: createHash('sha256').update(archive).digest('hex'),
    url: 'https://invalid.test/base.tgz',
  };
  let downloads = 0;
  const download = async () => {
    downloads++;
    return archive;
  };
  const build = await getBase({ cacheDir: dir, pin, download });
  const before = (await stat(join(build, 'package.json'))).mtimeMs;
  assert.equal(await getBase({ cacheDir: dir, pin, download }), build);
  assert.equal(downloads, 1);
  assert.equal((await stat(join(build, 'package.json'))).mtimeMs, before);
  await assert.rejects(
    getBase({
      cacheDir: dir,
      pin: { ...pin, sha256: '0'.repeat(64) },
      download,
    }),
    /checksum/i,
  );
  assert.equal(
    await readFile(join(build, 'out/nls.messages.js'), 'utf8'),
    'base',
  );
});
