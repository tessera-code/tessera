import { fork, type ChildProcess } from "node:child_process";
import { CancelledError, TesseraError, throwIfCancelled } from "@tessera/core";
import type { HostError, Request, Response } from "./protocol.js";

/** A failed request, carrying SQLite's error fields so `mapSqliteError` can read them. */
export class HostRequestError extends Error implements HostError {
  code?: string;
  errcode?: number;
  errstr?: string;
  index?: number;
  constructor(error: HostError) {
    super(error.message);
    this.name = "HostRequestError";
    Object.assign(this, error);
  }
}

interface Job {
  request: Request;
  resolve(value: unknown): void;
  reject(err: unknown): void;
  signal: AbortSignal | undefined;
  onAbort?: () => void;
}

/**
 * Talks to one host process (host.ts), which holds one SQLite connection.
 *
 * Requests run one at a time, in order. Cancelling a request that hasn't
 * started just drops it; cancelling the running one ends the process, which
 * is the only way to stop a running SQLite statement from Node. The next
 * request starts a fresh process, so anything the connection held (an open
 * transaction, temporary tables) is gone, as after a reconnect. SQLite's
 * journal keeps the file consistent when a process ends mid-write.
 */
export class HostClient {
  private child: ChildProcess | undefined;
  private readonly queue: Job[] = [];
  private running: { job: Job; id: number } | undefined;
  private nextId = 1;
  private closed = false;

  constructor(
    private readonly hostPath: string,
    private readonly open: Extract<Request, { op: "open" }>,
  ) {}

  request<T>(request: Request, signal?: AbortSignal): Promise<T> {
    throwIfCancelled(signal);
    if (this.closed) return Promise.reject(new TesseraError("not-connected", "Not connected."));
    return new Promise<T>((resolve, reject) => {
      const job: Job = { request, resolve: resolve as (v: unknown) => void, reject, signal };
      if (signal) {
        job.onAbort = () => this.abort(job);
        signal.addEventListener("abort", job.onAbort, { once: true });
      }
      this.queue.push(job);
      this.pump();
    });
  }

  /** Closes the connection: cleanly when idle, by ending the process when it's busy or doesn't exit. */
  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.queue.splice(0)) this.settle(job, undefined, new TesseraError("not-connected", "Disconnected."));
    if (this.running) this.settle(this.running.job, undefined, new TesseraError("not-connected", "Disconnected."));
    this.running = undefined;
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill(), 1000);
    await exited;
    clearTimeout(timer);
  }

  private pump(): void {
    if (this.running || this.closed || this.queue.length === 0) return;
    if (!this.child) {
      // A fresh process opens the file before anything else runs.
      let child: ChildProcess;
      try {
        child = this.spawn();
      } catch (err) {
        for (const job of this.queue.splice(0)) this.settle(job, undefined, err);
        return;
      }
      this.send(child, { request: this.open, resolve: () => undefined, reject: (err) => this.failOpen(err), signal: undefined });
      return;
    }
    this.send(this.child, this.queue.shift()!);
  }

  private send(child: ChildProcess, job: Job): void {
    const id = this.nextId++;
    this.running = { job, id };
    child.send({ id, request: job.request });
  }

  private spawn(): ChildProcess {
    const child = fork(this.hostPath, [], {
      serialization: "advanced",
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      // In Electron this runs the app's own binary as plain Node.
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      execArgv: ["--disable-warning=ExperimentalWarning"],
      windowsHide: true,
    });
    child.on("message", (message: Response) => this.onMessage(child, message));
    child.on("exit", () => this.onExit(child));
    // A process that never started emits no "exit"; one that did reports through "exit".
    child.on("error", () => {
      if (child.pid === undefined) this.onExit(child);
    });
    this.child = child;
    return child;
  }

  private onMessage(child: ChildProcess, message: Response): void {
    if (child !== this.child || !this.running || message.id !== this.running.id) return;
    const { job } = this.running;
    this.running = undefined;
    if (message.ok) this.settle(job, message.value);
    else this.settle(job, undefined, new HostRequestError(message.error));
    this.pump();
  }

  private onExit(child: ChildProcess): void {
    if (child !== this.child) return;
    this.child = undefined;
    const running = this.running;
    this.running = undefined;
    if (running) {
      this.settle(running.job, undefined, new TesseraError("internal", "The SQLite helper process stopped unexpectedly. Try again."));
    }
    this.pump();
  }

  /** The file couldn't be opened: nothing queued can run either. */
  private failOpen(err: unknown): void {
    for (const job of this.queue.splice(0)) this.settle(job, undefined, err);
    const child = this.child;
    this.child = undefined;
    child?.kill();
  }

  private abort(job: Job): void {
    const index = this.queue.indexOf(job);
    if (index >= 0) {
      this.queue.splice(index, 1);
      this.settle(job, undefined, new CancelledError());
      return;
    }
    if (this.running?.job !== job) return;
    // The statement is running: end the process. Queued requests go to a fresh one.
    this.running = undefined;
    const child = this.child;
    this.child = undefined;
    child?.kill();
    this.settle(job, undefined, new CancelledError());
    this.pump();
  }

  private settle(job: Job, value: unknown, err?: unknown): void {
    if (job.onAbort) job.signal?.removeEventListener("abort", job.onAbort);
    if (err === undefined) job.resolve(value);
    else job.reject(err);
  }
}
