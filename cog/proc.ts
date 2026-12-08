// Copyright © 2026 Michael Shields
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { constants } from "node:os";
import path from "node:path";
import { CogError, CommandFailed, Interrupted } from "./errors.ts";
import { note } from "./output.ts";

// Every child is an argv array with no host shell. Its environment is the
// parent's, unchanged except for what `env` adds.
export type Stdin = "ignore" | "inherit" | Uint8Array | { file: string };

export interface RunOptions {
  stdin?: Stdin;
  env?: Record<string, string>;
  cwd?: string;
  label?: string;
  quiet?: boolean;
  stdoutToStderr?: boolean;
}

const interruptions = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGQUIT: 131,
  SIGTERM: 143,
} as const;

// A signal is recorded; a running child finishes, and then the next call
// throws Interrupted so that the cleanup in the callers' finally blocks runs.
export class Signals {
  #status: number | null = null;
  #cleaning = false;
  readonly #rejecters = new Set<(error: Interrupted) => void>();
  readonly #handlers = new Map<string, () => void>();

  install(): void {
    for (const [name, status] of Object.entries(interruptions)) {
      if (this.#handlers.has(name)) {
        continue;
      }
      const handler = (): void => {
        this.#status ??= status;
        const error = new Interrupted(this.#status);
        for (const reject of this.#rejecters) {
          reject(error);
        }
      };
      this.#handlers.set(name, handler);
      process.on(name, handler);
    }
  }

  uninstall(): void {
    for (const [name, handler] of this.#handlers) {
      process.off(name, handler);
    }
    this.#handlers.clear();
    this.#status = null;
  }

  get status(): number | null {
    return this.#status;
  }

  check(childSignal?: string | number | null, childStatus?: number): void {
    if (
      typeof childSignal === "string" &&
      !this.#cleaning &&
      this.#handlers.has(childSignal) &&
      Object.hasOwn(interruptions, childSignal)
    ) {
      this.#status ??= interruptions[childSignal as keyof typeof interruptions];
    }
    if (this.#status !== null && !this.#cleaning) {
      throw new Interrupted(this.#status, childStatus);
    }
  }

  async cleanup(work: () => Promise<void>): Promise<void> {
    this.#cleaning = true;
    try {
      await work();
    } finally {
      this.#cleaning = false;
    }
  }

  // A hangup reaches cog and its children together, and a child can die of
  // SIGPIPE on the closed output before the loop has delivered the hangup;
  // without these turns of the loop, that death is reported as the failure.
  // The second turn runs behind a whole tick, which takes every signal that
  // has reached the process; the first can end a busy tick that left some. A
  // signal still on its way is not covered, and a timer is no substitute: one
  // that is already due fires right after the poll, before the next tick.
  async settle(): Promise<void> {
    const turn = (): Promise<void> =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    await turn();
    await turn();
  }

  // For an await that a signal should end at once, such as a child that
  // waits on the terminal. The rejection of work that the signal outruns, or
  // that check() abandons, is still observed here, so it cannot end cog as an
  // unhandled rejection.
  async race<T>(work: Promise<T>): Promise<T> {
    void Promise.allSettled([work]);
    this.check();
    let reject: ((error: Interrupted) => void) | undefined;
    const interrupted = new Promise<never>((_resolve, rejecter) => {
      reject = rejecter;
      this.#rejecters.add(rejecter);
    });
    try {
      return await Promise.race([work, interrupted]);
    } finally {
      if (reject) {
        this.#rejecters.delete(reject);
      }
    }
  }
}

export const signals = new Signals();

function labelOf(argv: readonly string[], options: RunOptions): string {
  return options.label ?? path.basename(argv[0] ?? "command");
}

function environment(options: RunOptions): Record<string, string | undefined> {
  return options.env ? { ...process.env, ...options.env } : process.env;
}

function stdinOf(
  stdin: Stdin | undefined,
): "ignore" | "inherit" | Blob | ReturnType<typeof Bun.file> {
  if (stdin === undefined || stdin === "ignore") {
    return "ignore";
  }
  if (stdin === "inherit") {
    return "inherit";
  }
  if (stdin instanceof Uint8Array) {
    return new Blob([Buffer.from(stdin)]);
  }
  return Bun.file(stdin.file);
}

interface Child {
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: string | number | null;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  kill(signal?: NodeJS.Signals): void;
}

function spawn(
  argv: readonly string[],
  options: RunOptions,
  stdout: "inherit" | "ignore" | "pipe" | 2,
  stdin: unknown = stdinOf(options.stdin),
  stderr: "inherit" | "ignore" | "pipe" = options.quiet ? "ignore" : "inherit",
): Child {
  signals.check();
  const [program, ...rest] = argv;
  if (program === undefined) {
    throw new CogError("no command to run");
  }
  try {
    return Bun.spawn([program, ...rest], {
      stdin: stdin as "ignore",
      stdout,
      stderr,
      env: environment(options),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    }) as unknown as Child;
  } catch {
    throw new CogError(`cannot run ${path.basename(program)}`);
  }
}

export function statusOf(
  child: Pick<Child, "exitCode" | "signalCode">,
): number {
  if (child.exitCode !== null) {
    return child.exitCode;
  }
  const code = child.signalCode;
  if (code === null) {
    throw new CogError("a child ended with neither a status nor a signal");
  }
  if (typeof code === "number") {
    return 128 + code;
  }
  const number = (constants.signals as Record<string, number | undefined>)[
    code
  ];
  if (number === undefined) {
    throw new CogError(`a child ended with the unknown signal ${code}`);
  }
  return 128 + number;
}

function stdoutOf(options: RunOptions): "inherit" | "ignore" | 2 {
  if (options.quiet) {
    return "ignore";
  }
  return options.stdoutToStderr ? 2 : "inherit";
}

// Resolves to the exit status, for a caller that treats failure as an answer.
// A recorded signal throws Interrupted instead, whatever the child did, and
// carries that status as childStatus.
export async function runStatus(
  argv: readonly string[],
  options: RunOptions = {},
): Promise<number> {
  const child = spawn(argv, options, stdoutOf(options));
  await child.exited;
  await signals.settle();
  let status: number;
  try {
    status = statusOf(child);
  } catch (error) {
    signals.check(child.signalCode);
    throw error;
  }
  signals.check(child.signalCode, status);
  return status;
}

export async function run(
  argv: readonly string[],
  options: RunOptions = {},
): Promise<void> {
  const status = await runStatus(argv, options);
  if (status !== 0) {
    throw new CommandFailed(labelOf(argv, options), status);
  }
}

// A child that passes maxBytes of output, or has not exited after timeout
// milliseconds, is killed with SIGKILL, which no cog handler reads as an
// interruption, and the call fails with a message that never quotes the output.
// With stderrBytes, the child's standard error never reaches the terminal: the
// first stderrBytes of it are shown, one line each under the child's label and
// with every byte outside printable ASCII replaced, when the child fails or is
// killed, since a guest chooses those bytes.
export interface CaptureLimits {
  maxBytes?: number;
  timeout?: number;
  stderrBytes?: number;
}

function showStandardError(label: string, chunks: readonly Uint8Array[]): void {
  let text = "";
  for (const chunk of chunks) {
    for (const byte of chunk) {
      text +=
        byte === 0x0a || (byte >= 0x20 && byte < 0x7f)
          ? String.fromCodePoint(byte)
          : "?";
    }
  }
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length > 0) {
    note(lines.map((line) => `${label}: ${line}`).join("\n"));
  }
}

export async function captureBytes(
  argv: readonly string[],
  options: RunOptions & CaptureLimits = {},
): Promise<Uint8Array> {
  const keep = options.stderrBytes;
  const child = spawn(
    argv,
    options,
    "pipe",
    undefined,
    keep === undefined ? undefined : "pipe",
  );
  const reader = child.stdout.getReader();
  const errors = keep === undefined ? undefined : child.stderr.getReader();
  const stopped: { why: string | null } = { why: null };
  const abandon = async (): Promise<void> => {
    for (const stream of [reader, errors]) {
      try {
        await stream?.cancel();
      } catch {
        // The reason to stop is what gets reported.
      }
    }
  };
  // A grandchild, such as the ssh of limactl shell, can hold the pipe open
  // after the child is gone, so the read is cancelled as well.
  const stop = (why: string): void => {
    stopped.why ??= why;
    child.kill("SIGKILL");
    void abandon();
  };
  const timer =
    options.timeout === undefined
      ? undefined
      : setTimeout(() => {
          stop("did not finish in time");
        }, options.timeout);
  const chunks: Uint8Array[] = [];
  const reading = (async (): Promise<void> => {
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      total += value.length;
      if (options.maxBytes !== undefined && total > options.maxBytes) {
        stop("printed too much");
        return;
      }
      chunks.push(value);
    }
  })();
  const diagnostics: Uint8Array[] = [];
  const draining = (async (): Promise<void> => {
    let kept = 0;
    for (;;) {
      const { done, value } = (await errors?.read()) ?? { done: true };
      if (done) {
        return;
      }
      const room = Math.max(0, (keep ?? 0) - kept);
      if (room > 0) {
        const part = value.slice(0, room);
        kept += part.length;
        diagnostics.push(part);
      }
    }
  })();
  const [, read] = await Promise.allSettled([child.exited, reading, draining]);
  clearTimeout(timer);
  await signals.settle();
  signals.check(child.signalCode);
  if (stopped.why !== null) {
    showStandardError(labelOf(argv, options), diagnostics);
    throw new CogError(`${labelOf(argv, options)} ${stopped.why}`);
  }
  if (read.status === "rejected") {
    throw read.reason;
  }
  const status = statusOf(child);
  if (status !== 0) {
    showStandardError(labelOf(argv, options), diagnostics);
    throw new CommandFailed(labelOf(argv, options), status);
  }
  const bytes = new Uint8Array(
    chunks.reduce((n, chunk) => n + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

// A loop, since a pattern that ends in $ takes time that grows with the square
// of a run of newlines inside the output of a guest.
function withoutTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text.codePointAt(end - 1) === 0x0a) {
    end--;
  }
  return text.slice(0, end);
}

export async function capture(
  argv: readonly string[],
  options: RunOptions & CaptureLimits = {},
): Promise<string> {
  return withoutTrailingNewlines(
    new TextDecoder().decode(await captureBytes(argv, options)),
  );
}

// producer | consumer: either failing fails the pipeline.
export async function pipe(
  producer: readonly string[],
  consumer: readonly string[],
  options: {
    producer?: RunOptions;
    consumer?: RunOptions;
  } = {},
): Promise<void> {
  const first = spawn(producer, options.producer ?? {}, "pipe");
  let second: Child;
  try {
    second = spawn(
      consumer,
      options.consumer ?? {},
      stdoutOf(options.consumer ?? {}),
      first.stdout,
    );
  } catch (error) {
    first.kill();
    await first.exited;
    throw error;
  }
  await Promise.all([first.exited, second.exited]);
  await signals.settle();
  signals.check(second.signalCode);
  signals.check(first.signalCode);
  const consumed = statusOf(second);
  if (consumed !== 0) {
    throw new CommandFailed(
      labelOf(consumer, options.consumer ?? {}),
      consumed,
    );
  }
  const produced = statusOf(first);
  if (produced !== 0) {
    throw new CommandFailed(
      labelOf(producer, options.producer ?? {}),
      produced,
    );
  }
}

// Replaces this process, keeping its PID, terminal and environment.
export function replace(argv: readonly string[]): never {
  const [program, ...rest] = argv;
  if (program === undefined || !path.isAbsolute(program)) {
    throw new CogError("cannot replace the process without an absolute path");
  }
  if (typeof process.execve !== "function") {
    throw new CogError("this runtime cannot replace the process");
  }
  process.execve(program, [program, ...rest], process.env);
  throw new CogError("cannot replace the process");
}
