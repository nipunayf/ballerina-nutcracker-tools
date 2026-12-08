import {
  BATCH_LIMIT,
  OutputTail,
  record,
  reasons,
  RUNNER_VERSION,
  type StartRequest,
} from './runnerProtocol';

interface GoRuntime {
  importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}
declare const self: DedicatedWorkerGlobalScope & {
  Go: new () => GoRuntime;
  onBallerinaRunnerReady?: () => void;
  ballerinaRunnerStart(
    request: string,
    emit: (event: string) => Promise<void>,
  ): string | null;
};
let runId: string | undefined;
let ready = false;
let started = false;
let ended = false;
let failed = false;
let sequence = 0;
let inFlight: number | undefined;
const pending = new OutputTail();
let terminal: Record<string, unknown> | undefined;
let flushTimer: ReturnType<typeof setTimeout> | undefined;
interface Delivery {
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}
let delivery: Delivery | undefined;

function checkpoint(): Promise<void> {
  // Go awaits each callback; even synchronous burst producers share one pending
  // checkpoint instead of allocating a resolver for every logical output event.
  delivery ??= (() => {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    return { promise, resolve, reject };
  })();
  return delivery.promise;
}
function settle(): void {
  const accepted = delivery;
  delivery = undefined;
  accepted?.resolve();
}
function flush(): void {
  flushTimer = undefined;
  if (inFlight !== undefined || ended) return;
  try {
    const part = pending.take(BATCH_LIMIT);
    if (part) {
      const next = sequence + 1;
      self.postMessage({
        type: 'output',
        runId,
        sequence: next,
        ...part,
        droppedBytes: pending.droppedBytes,
      });
      inFlight = sequence = next;
      pending.droppedBytes = 0;
      // Posted, not merely scheduled. The bridge can now resume interpretation.
      // A subsequent write will wait for the current batch's acknowledgement.
      if (pending.bytes === 0 && !terminal) settle();
    } else if (terminal) {
      self.postMessage(terminal);
      ended = true;
      settle();
    } else settle();
  } catch (error) {
    // If even the failure result cannot be posted, surface an uncaught worker
    // error to the host rather than leave it waiting for an impossible result.
    if (failed) throw error;
    fail('worker', error);
  }
}
function scheduleFlush(): void {
  flushTimer ??= setTimeout(flush, 0);
}
function fail(reason: string, error: unknown): void {
  if (ended || failed) return;
  failed = true;
  const rejected = delivery;
  delivery = undefined;
  rejected?.reject(error);
  terminal = {
    type: 'terminal',
    runId,
    status: 'failed',
    reason,
    message: String(error),
  };
  scheduleFlush();
}
function emit(text: string): Promise<void> {
  try {
    if (terminal) throw new Error('event after terminal');
    const event = record(JSON.parse(text) as unknown);
    if (event.runId !== runId) throw new Error('mismatched Go runId');
    if (event.type === 'output') {
      if (
        (event.stream !== 'stdout' && event.stream !== 'stderr') ||
        typeof event.text !== 'string'
      )
        throw new Error('malformed Go output');
      pending.push(event.stream, event.text);
    } else if (event.type === 'terminal') {
      if (
        typeof event.message !== 'string' ||
        (event.status !== 'completed' && event.status !== 'failed') ||
        (event.status === 'completed' &&
          (event.exitCode !== 0 || event.reason !== undefined)) ||
        (event.status === 'failed' && !reasons.includes(event.reason as string))
      )
        throw new Error('malformed Go terminal');
      terminal = event;
    } else throw new Error('unknown Go event');
    const accepted = checkpoint();
    scheduleFlush();
    return accepted;
  } catch (error) {
    fail('protocol', error);
    return Promise.reject(error);
  }
}
async function bootstrap(wasm: Uint8Array<ArrayBuffer>): Promise<void> {
  try {
    const go = new self.Go();
    const { instance } = await WebAssembly.instantiate(wasm, go.importObject);
    self.onBallerinaRunnerReady = () => {
      if (ready || terminal) return;
      ready = true;
      self.postMessage({ type: 'ready', runId, version: RUNNER_VERSION });
    };
    // This promise is the worker lifetime, not bootstrap readiness.
    void go.run(instance).then(
      () => fail('worker', 'Go runtime exited unexpectedly'),
      (error: unknown) => fail('worker', error),
    );
  } catch (error) {
    fail('bootstrap', error);
  }
}
self.onmessage = (event: MessageEvent<unknown>) => {
  if (ended) return;
  try {
    const message = record(event.data);
    if (message.type === 'bootstrap') {
      if (
        runId ||
        typeof message.runId !== 'string' ||
        !message.runId.trim() ||
        message.version !== RUNNER_VERSION ||
        !(message.wasm instanceof Uint8Array)
      )
        throw new Error('invalid bootstrap');
      runId = message.runId;
      void bootstrap(message.wasm as Uint8Array<ArrayBuffer>);
      return;
    }
    if (!runId || message.runId !== runId) throw new Error('mismatched runId');
    if (message.type === 'ack') {
      if (message.sequence !== inFlight || inFlight === undefined)
        throw new Error('unexpected acknowledgement');
      inFlight = undefined;
      scheduleFlush();
    } else if (message.type === 'start') {
      if (!ready || started || message.version !== RUNNER_VERSION)
        throw new Error('invalid start');
      started = true;
      // Forward the exact envelope: Go rejects unknown fields.
      const rejected = self.ballerinaRunnerStart(
        JSON.stringify(message as unknown as StartRequest),
        emit,
      );
      if (rejected !== null) fail('protocol', rejected);
    } else throw new Error('unknown host message');
  } catch (error) {
    fail('protocol', error);
  }
};
self.onerror = (event) => {
  fail('worker', event.message);
};
self.onunhandledrejection = (event) => {
  fail('worker', event.reason);
};
