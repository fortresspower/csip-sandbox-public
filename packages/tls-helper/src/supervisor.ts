import { isMainThread } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { CsipConfigurationError, CsipError } from '../../client-core/src/types.js';
import { decode, encode, MAX_FRAME, Reader, READY, words, type Exchange, type Reply } from './protocol.js';

/** A write with this error never reached the helper. One that may have left it is a CsipWriteUnknownError. */
export class CsipNativeUnavailableError extends CsipError {
  readonly code = 'CSIP_NATIVE_UNAVAILABLE';
  constructor() {
    super('CSIP native TLS helper is unavailable', 'server', false);
    this.name = 'CsipNativeUnavailableError';
  }
}

export class CsipWriteUnknownError extends CsipError {
  readonly code = 'CSIP_WRITE_UNKNOWN';
  constructor(cause: unknown) {
    super('Write outcome unknown. Reconcile before sending another write.', 'server', false, cause);
    this.name = 'CsipWriteUnknownError';
  }
}

// What one transport may use at once, what waits behind it, and the places of the helper for all (SLOTS in helper.c).
const LANE = 24, QUEUE = 64, TOTAL = 192;
// Memory of active requests, counted as answer limit plus body. An ordinary body does not count, so that 24
// requests with a limit of 1 MiB fit, and eight such transports. The largest limit with the largest body fits as well.
const LANE_BYTES = 3 * MAX_FRAME, TOTAL_BYTES = 192 << 20, SMALL_BODY = 64 << 10;

/** The requests of one transport. A server that never answers can only fill its own. */
interface Lane { id: number; waiting: Set<Task>; active: number; bytes: number }

/** The place and the connection stay taken until the caller has read the answer and says if it was good. */
type Settled = Reply & { settle: (good: boolean) => void };

interface Task {
  lane: Lane;
  bytes: number;
  exchange: Exchange;
  signal: AbortSignal;
  resolve: (reply: Settled) => void;
  reject: (error: unknown) => void;
  cancel: () => void;
  watchdog?: NodeJS.Timeout;
}

function launch() {
  return spawn('/opt/csip/csip-helper', [], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
}

class Supervisor {
  private child?: ReturnType<typeof launch>;
  private ready?: Promise<void>;
  private state: 'stopped' | 'starting' | 'ready' | 'unavailable' = 'stopped';
  private retryAt = 0;
  private failures = 0;
  private next = 0;
  private blocked = false;
  // Transports with waiting requests, the next in turn first
  private lanes = new Set<Lane>();
  private lastLane = 0;
  private active = new Map<number, Task>();
  private bytes = 0;
  private heard = 0;
  private stopChild?: () => void;

  status() { return { state: this.state, pid: this.child?.pid }; }

  start(): Promise<void> {
    if (this.ready) return this.ready;
    if (!isMainThread || performance.now() < this.retryAt) return Promise.reject(new CsipNativeUnavailableError());
    this.state = 'starting';
    let child: ReturnType<typeof launch>;
    // Some errors of a damaged file are thrown, the others are events.
    try { child = this.child = launch(); }
    catch { return Promise.reject(this.unavailable()); }
    const reader = new Reader();
    this.ready = new Promise<void>((resolve, reject) => {
      const fail = (stopping = false) => {
        if (this.child !== child) return;
        clearTimeout(timer);
        this.child = this.ready = this.stopChild = undefined;
        this.blocked = false;
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        this.state = 'stopped';
        reject(stopping ? new CsipNativeUnavailableError() : this.unavailable());
        // Each request has its own error, because each says on its own if it may have been sent.
        for (const lane of this.lanes) {
          for (const task of lane.waiting) this.refuse(task, new CsipNativeUnavailableError());
          lane.waiting.clear();
        }
        this.lanes.clear();
        for (const [id, task] of this.active) {
          this.done(id, task);
          this.refuse(task, this.failure(task, new CsipNativeUnavailableError()));
        }
      };
      this.stopChild = () => fail(true);
      const timer = setTimeout(fail, 5000);
      child.once('error', () => fail());
      child.once('close', () => fail());
      child.stdin.on('error', () => fail());
      child.stdout.on('error', () => fail());
      child.stdout.on('end', () => fail());
      child.stdin.on('drain', () => {
        if (this.child !== child) return;
        this.blocked = false;
        this.pump();
      });
      child.stdout.on('data', (chunk: Buffer) => {
        if (this.child !== child) return;
        this.heard = performance.now();
        try {
          reader.push(chunk, frame => {
            if (this.state === 'starting') {
              if (!frame.equals(Buffer.from(READY))) throw new Error();
              clearTimeout(timer);
              this.state = 'ready';
              resolve();
              return;
            }
            const reply = decode(frame);
            const task = this.active.get(reply.id);
            if (!task) throw new Error();
            this.failures = 0;
            this.release(task);
            // After an error or a cancel the helper keeps nothing for this ID, and nobody else settles it.
            const over = reply.code || task.signal.aborted;
            const settle = (good: boolean) => {
              if (this.active.get(reply.id) !== task) return;
              if (!over && task.exchange.method !== 'DELETE') this.write(good ? words(8, reply.id, 1) : words(4, reply.id));
              this.done(reply.id, task);
              this.pump();
            };
            if (over) settle(false);
            task.resolve({ ...reply, settle });
          });
        } catch { fail(); }
      });
    });
    return this.ready;
  }

  private unavailable() {
    const error = new CsipNativeUnavailableError();
    this.state = 'unavailable';
    this.retryAt = performance.now() + Math.min(30_000, 100 * 2 ** this.failures++);
    process.emitWarning(error.message, { code: error.code });
    return error;
  }

  stop() {
    this.stopChild?.();
    this.state = 'stopped';
    this.failures = this.retryAt = 0;
  }

  private failure(task: Task, cause: unknown) {
    return task.exchange.method === 'GET' ? cause : new CsipWriteUnknownError(cause);
  }

  private done(id: number, task: Task) {
    this.active.delete(id);
    task.lane.active--;
    task.lane.bytes -= task.bytes;
    this.bytes -= task.bytes;
  }

  private release(task: Task) {
    clearTimeout(task.watchdog);
    task.signal.removeEventListener('abort', task.cancel);
  }

  // The reason of a cancel can be any value, also a false one.
  private refuse(task: Task, error: unknown) {
    this.release(task);
    task.reject(error);
  }

  private write(bytes: Buffer) {
    if (!this.child!.stdin.write(bytes, () => bytes.fill(0))) this.blocked = true;
  }

  private pump() {
    // A transport that got a place goes to the end, and the loop comes back to it.
    for (const lane of this.lanes) {
      if (this.blocked || this.active.size >= TOTAL) return;
      const [task] = lane.waiting;
      if (lane.active >= LANE || lane.bytes + task.bytes > LANE_BYTES) continue;
      if (this.bytes + task.bytes > TOTAL_BYTES) return;
      lane.waiting.delete(task);
      this.lanes.delete(lane);
      if (lane.waiting.size) this.lanes.add(lane);
      const id = this.next = (this.next + 1) >>> 0 || 1;
      let bytes;
      try { bytes = encode(id, task.exchange); }
      catch (error) { this.refuse(task, error); continue; }
      this.active.set(id, task);
      task.exchange.track.sent = true;
      lane.active++;
      lane.bytes += task.bytes;
      this.bytes += task.bytes;
      this.write(bytes);
    }
  }

  lane(): Lane { return { id: this.lastLane = (this.lastLane + 1) >>> 0 || 1, waiting: new Set(), active: 0, bytes: 0 }; }

  /** Ends the kept connections. The requests of the lane must have been cancelled before. */
  close(lane: Lane) { if (this.state === 'ready') this.write(words(8, 0, lane.id)); }

  send(lane: Lane, fields: Omit<Exchange, 'lane'>, signal: AbortSignal): Promise<Settled> {
    signal.throwIfAborted();
    if (this.state !== 'ready') throw new CsipNativeUnavailableError();
    const size = Buffer.byteLength(fields.body);
    if (size > MAX_FRAME) throw new CsipConfigurationError('Request exceeds helper limits');
    if (lane.waiting.size >= QUEUE) throw new CsipError('CSIP request queue full', 'server', true);
    return new Promise((resolve, reject) => {
      const exchange = { ...fields, lane: lane.id };
      const bytes = exchange.limit + (size > SMALL_BODY ? size : 0);
      const task: Task = { lane, bytes, exchange, signal, resolve, reject, cancel: () => {
        if (lane.waiting.delete(task)) {
          if (!lane.waiting.size) this.lanes.delete(lane);
          return this.refuse(task, signal.reason);
        }
        for (const [id, current] of this.active) {
          if (current !== task) continue;
          reject(this.failure(task, signal.reason));
          this.write(words(4, id));
          // After a pause of the host the timer runs before the waiting answer is read. Let one read phase pass.
          // The acknowledgement can also wait behind large answers. A helper that still delivers is healthy.
          const watch = () => {
            task.watchdog = setTimeout(() => setImmediate(() => {
              if (this.active.get(id) !== task) return;
              if (performance.now() - this.heard < 1000) watch();
              else this.child?.kill('SIGKILL');
            }), 1000);
          };
          watch();
        }
      } };
      signal.addEventListener('abort', task.cancel, { once: true });
      lane.waiting.add(task);
      this.lanes.add(lane);
      this.pump();
    });
  }
}

// Also share the instance across duplicate imports of the release bundle.
const key = Symbol.for('csip.tls.supervisor.v1');
const registry = process as NodeJS.Process & { [key]?: Supervisor };
/** @internal */
export const supervisor = registry[key] ??= new Supervisor();
export const startCsipHelper = () => supervisor.start();
export const stopCsipHelper = () => supervisor.stop();
export const csipHelperStatus = () => supervisor.status();
