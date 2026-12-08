const esbuild = require('esbuild');
const fs = require('node:fs');

async function build() {
  const common = {
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    external: ['vscode'],
    logLevel: 'info',
  };
  await esbuild.build({
    ...common,
    entryPoints: [
      'src/web/extension.ts',
      'src/web/test/suite/extensionTests.ts',
    ],
    outbase: 'src/web',
    outdir: 'dist/web',
  });
  await esbuild.build({
    ...common,
    entryPoints: ['web/workspace-extension/extension.ts'],
    outfile: 'dist/hosting/workspace-extension/extension.js',
  });
  await esbuild.build({
    ...common,
    entryPoints: ['src/web/worker.ts', 'src/web/runnerWorker.ts'],
    outdir: 'dist/web',
    banner: { js: fs.readFileSync('dist/wasm_exec.js', 'utf8') },
  });
}

build().catch(() => process.exit(1));
