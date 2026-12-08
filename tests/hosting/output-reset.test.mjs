import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { getBase } from '../../scripts/launch.mjs';
import { transformWorkbench } from '../../scripts/vscode-output-reset-runtime.mjs';
import { createOutputReset } from '../../scripts/vscode-output-reset-runtime.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
};
function fixture({ attached = true, initial = '' } = {}) {
  const failures = [];
  const reset = createOutputReset((error) => failures.push(error));
  const resource = { toString: () => 'memory:/runner.log' };
  let content = initial,
    backup = '';
  const operations = [];
  const adapter = {
    ready: Promise.resolve(),
    async append(text) {
      operations.push(`append:${text}`);
      if (content.length > 24) {
        backup = content;
        content = '';
      }
      content += text;
    },
    async truncate() {
      operations.push('truncate');
      content = '';
    },
    schedule() {},
  };
  reset.observe(resource);
  assert(
    reset.register('ballerina.nutcracker', 'Ballerina Run', 'runner', resource),
  );
  if (attached) reset.attach(resource, adapter);
  return {
    reset,
    resource,
    adapter,
    failures,
    operations,
    content: () => content,
    backup: () => backup,
  };
}

test('scoped log/clear/log boundary is synchronous before writer attachment', async () => {
  const f = fixture({ attached: false });
  f.reset.log(f.resource, 'old');
  const cleared = f.reset.clear('runner');
  f.reset.log(f.resource, 'new😀');
  const flushed = f.reset.flush(f.resource);
  f.reset.attach(f.resource, f.adapter);
  await cleared;
  await flushed;
  assert.deepEqual(f.operations, ['append:old', 'truncate', 'append:new😀']);
  assert.equal(f.content(), 'new😀');
});

for (const phase of ['initialize', 'write', 'rotation', 'initial loading']) {
  test(`reset during ${phase} settles older operations and does not mix newer text`, async () => {
    const f = fixture({
      attached: false,
      initial: phase === 'rotation' ? 'earlier'.repeat(10) : '',
    });
    const gate = deferred();
    const entered = deferred();
    if (phase === 'initialize') f.adapter.ready = gate.promise;
    else if (phase === 'initial loading')
      f.reset.bindModel(f.resource, {
        suspend() {},
        settle: () => gate.promise,
        clear() {},
        refresh() {},
      });
    else {
      const append = f.adapter.append;
      f.adapter.append = async (text) => {
        entered.resolve();
        await gate.promise;
        await append(text);
      };
    }
    f.reset.attach(f.resource, f.adapter);
    f.reset.log(f.resource, 'old'.repeat(12));
    const old = f.reset.flush(f.resource);
    if (phase === 'write' || phase === 'rotation') await entered.promise;
    const cleared = f.reset.clear('runner');
    f.reset.log(f.resource, 'tail');
    const next = f.reset.flush(f.resource);
    gate.resolve();
    await Promise.all([old, cleared, next]);
    assert.equal(f.content(), 'tail');
    if (phase === 'rotation') assert.equal(f.backup(), 'earlier'.repeat(10));
    assert.deepEqual(f.operations, [
      'append:' + 'old'.repeat(12),
      'truncate',
      'append:tail',
    ]);
  });
}

for (const phase of ['stat', 'read', 'returned content']) {
  test(`reset invalidates ${phase} and later consumption`, async () => {
    const f = fixture();
    const token = f.reset.ticket(f.resource);
    let consumed = false;
    const value = f.reset.guard(token, {
      content: 'old',
      consume() {
        consumed = true;
      },
    });
    const cleared = f.reset.clear('runner');
    assert.equal(f.reset.valid(token), false);
    assert.equal(value.content, '');
    value.consume();
    assert.equal(consumed, false);
    await cleared;
    assert.equal(f.reset.valid(token), false);
    assert.equal(value.content, '');
  });
}

test('polling and initial loading are suspended, rebased and resumed in order', async () => {
  const f = fixture();
  const calls = [];
  const provider = {
    resource: f.resource,
    watching: true,
    endOffset: 900,
    startOffset: 900,
    etag: 'old',
    unwatch() {
      calls.push('unwatch');
      this.watching = false;
    },
    watch() {
      calls.push('watch');
      this.watching = true;
    },
    reset(offset) {
      this.startOffset = this.endOffset = offset;
    },
  };
  f.reset.bindProvider(provider);
  f.reset.bindModel(f.resource, {
    suspend() {
      calls.push('cancel');
    },
    settle() {},
    clear() {
      calls.push('clear');
    },
    refresh() {
      calls.push('refresh');
    },
  });
  const cleared = f.reset.clear('runner');
  assert(f.reset.deferWatch(provider));
  assert.equal(f.reset.valid(f.reset.ticket(f.resource)), false);
  await cleared;
  assert.equal(provider.startOffset, 0);
  assert.equal(provider.endOffset, 0);
  assert.equal(provider.etag, undefined);
  assert.deepEqual(calls, ['unwatch', 'cancel', 'clear', 'watch', 'refresh']);
});

test('native rotation survives repeated scoped resets, UTF-8 and missing newline', async () => {
  const f = fixture();
  for (let n = 0; n < 4; n++) {
    f.reset.log(f.resource, '😀'.repeat(20));
    await f.reset.flush(f.resource);
    f.reset.log(f.resource, 'rotated');
    await f.reset.flush(f.resource);
    assert.equal(f.content(), 'rotated');
    assert(f.backup());
    await f.reset.clear('runner');
    f.reset.log(f.resource, 'é no newline');
    await f.reset.flush(f.resource);
    assert.equal(f.content(), 'é no newline');
  }
});

test('failed truncate poisons the stream and does not release newer output', async () => {
  const f = fixture();
  f.adapter.truncate = async () => {
    throw new Error('truncate denied');
  };
  const clear = f.reset.clear('runner');
  f.reset.log(f.resource, 'not successful');
  const write = f.reset.flush(f.resource);
  await assert.rejects(clear, /truncate denied/);
  await assert.rejects(write, /truncate denied/);
  assert.equal(f.content(), '');
  assert.equal(f.failures.length, 1);
  assert.equal(f.reset.valid(f.reset.ticket(f.resource)), false);
});

test('disposal removes resource associations and rejects pending reset', async () => {
  const f = fixture({ attached: false });
  const clear = f.reset.clear('runner');
  f.reset.dispose('runner');
  await assert.rejects(clear, /disposed/);
  assert.equal(f.reset.hasChannel('runner'), false);
  assert.equal(f.reset.log(f.resource, 'late'), false);
});

test('non-runner channels and unowned same-label channels remain untouched', () => {
  const reset = createOutputReset();
  const resource = { toString: () => 'memory:/other.log' };
  reset.observe(resource);
  assert.equal(
    reset.register('someone.else', 'Ballerina Run', 'other', resource),
    false,
  );
  assert.equal(
    reset.register('ballerina.nutcracker', 'Other', 'other', resource),
    false,
  );
  assert.equal(reset.log(resource, 'raw'), false);
  assert.equal(reset.flush(resource), undefined);
  assert.equal(reset.clear('other'), undefined);
  const token = reset.ticket(resource);
  assert.equal(reset.valid(token), true);
});

// Execute the exact transformed pinned provider, not a second provider algorithm.
// Stubs replace only platform dependencies; stat/read completion is controlled.
for (const phase of ['stat', 'read', 'returned content']) {
  test(`pinned FileContentProvider fences stale ${phase} across physical reset`, async () => {
    const base = await getBase();
    const bundle = transformWorkbench(
      await readFile(
        join(base, 'out/vs/workbench/workbench.web.main.internal.js'),
        'utf8',
      ),
    );
    const start = bundle.indexOf('var Hct=class');
    const end = bundle.indexOf(';Hct=w(', start);
    assert(start > 0 && end > start);
    const f = fixture();
    class Disposable {
      _register(value) {
        return value;
      }
    }
    class Emitter {
      count = 0;
      event = () => ({ dispose() {} });
      fire() {
        this.count++;
      }
    }
    class Delayer {
      trigger() {
        return Promise.resolve();
      }
      cancel() {}
    }
    const Provider = runInNewContext(`${bundle.slice(start, end)};Hct`, {
      x: Disposable,
      M: Emitter,
      Nc: Delayer,
      j: (dispose) => ({ dispose }),
      Kn: (value) => typeof value === 'number',
      Ps: () => 0,
      __nutcrackerOutputReset: f.reset,
    });
    const gate = deferred();
    const files = {
      hasProvider: () => true,
      stat: () => gate.promise,
      readFile: () =>
        phase === 'returned content'
          ? Promise.resolve({ value: Buffer.from('old'), etag: 'old' })
          : gate.promise,
    };
    const provider = new Provider(
      { resource: f.resource },
      files,
      {},
      { trace() {} },
    );
    provider.parseLogEntries = () => [];
    provider.endOffset = provider.startOffset = 900;
    const pending =
      phase === 'stat' ? provider.doWatch() : provider.getContent();
    const returned = phase === 'returned content' ? await pending : undefined;
    const clear = f.reset.clear('runner');
    await clear;
    gate.resolve(
      phase === 'stat'
        ? { etag: 'old', size: 1 }
        : { value: Buffer.from('old'), etag: 'old' },
    );
    const result = returned ?? (await pending);
    if (phase !== 'stat') {
      assert.equal(result.content, '');
      result.consume();
    }
    assert.equal(provider.endOffset, 0);
    assert.equal(provider.startOffset, 0);
    assert.equal(provider.etag, undefined);
    assert.equal(provider._onDidAppend.count, 0);
    assert.equal(provider._onDidReset.count, 0);
  });
}
