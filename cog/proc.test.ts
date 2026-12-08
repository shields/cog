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

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { constants } from "node:os";
import path from "node:path";
import { afterEach, describe, onTestFinished, test } from "bun:test";
import { CogError, CommandFailed, Interrupted } from "./errors.ts";
import {
  capture,
  captureBytes,
  pipe,
  run,
  runStatus,
  signals,
  statusOf,
} from "./proc.ts";
import { captureOutput } from "./sessions.fixture.ts";

function directory(): string {
  const result = mkdtempSync(path.join(os.tmpdir(), "cog-proc-"));
  onTestFinished(() => {
    rmSync(result, { recursive: true, force: true });
  });
  return result;
}

async function failure(work: () => Promise<unknown>): Promise<Error> {
  try {
    await work();
  } catch (error) {
    assert.ok(error instanceof Error, String(error));
    return error;
  }
  return assert.fail("expected a failure");
}

afterEach(() => {
  signals.uninstall();
});

describe("run", () => {
  test("succeeds on status 0", async () => {
    await run(["/usr/bin/true"]);
  });

  test("throws the child's status under the program's name, never its arguments", async () => {
    const error = await failure(() =>
      run(["/bin/sh", "-c", "exit 7", "COG_SECRET_MARKER"]),
    );
    assert.ok(error instanceof CommandFailed);
    assert.equal(error.status, 7);
    assert.equal(error.message, "sh failed with status 7");
  });

  test("takes a label for the message", async () => {
    const error = await failure(() =>
      run(["/bin/sh", "-c", "exit 3"], { label: "limactl start" }),
    );
    assert.equal(error.message, "limactl start failed with status 3");
  });

  test("reports a child that a signal killed as 128 plus the signal", async () => {
    const error = await failure(() => run(["/bin/sh", "-c", "kill -TERM $$"]));
    assert.ok(error instanceof CommandFailed);
    assert.equal(error.status, 143);
  });

  test("a program that cannot start is a fixed message", async () => {
    const error = await failure(() => run(["/nonexistent/COG_MARKER/tool"]));
    assert.ok(error instanceof CogError);
    assert.equal(error.message, "cannot run tool");
  });

  test("runStatus returns a failure as the answer", async () => {
    assert.equal(await runStatus(["/bin/sh", "-c", "exit 5"]), 5);
    assert.equal(
      await runStatus(["/bin/sh", "-c", "echo hidden >&2; exit 1"], {
        quiet: true,
      }),
      1,
    );
  });
});

describe("statusOf", () => {
  test("is the exit code of a child that exited", () => {
    assert.equal(statusOf({ exitCode: 7, signalCode: null }), 7);
  });

  test("is 128 plus the number of a signal that has a name", () => {
    assert.equal(statusOf({ exitCode: null, signalCode: "SIGTERM" }), 143);
  });

  test("is 128 plus a signal that is a number", () => {
    assert.equal(statusOf({ exitCode: null, signalCode: 35 }), 163);
  });

  test("refuses a signal name that the platform lacks", () => {
    assert.throws(
      () => statusOf({ exitCode: null, signalCode: "SIGCOG" }),
      (error: unknown) =>
        error instanceof CogError &&
        error.message === "a child ended with the unknown signal SIGCOG",
    );
  });

  test("refuses a child with neither a status nor a signal", () => {
    assert.throws(
      () => statusOf({ exitCode: null, signalCode: null }),
      (error: unknown) =>
        error instanceof CogError &&
        error.message === "a child ended with neither a status nor a signal",
    );
  });
});

describe("standard input", () => {
  test("is empty unless something is meant for the child", async () => {
    assert.equal(await capture(["/bin/cat"]), "");
    assert.equal(await capture(["/bin/cat"], { stdin: "ignore" }), "");
  });

  test("is the bytes given, unchanged", async () => {
    const bytes = Uint8Array.from([0x61, 0xff, 0x00, 0x0a, 0x62]);
    const file = path.join(directory(), "out");
    await run(["/bin/sh", "-c", 'cat > "$1"', "sh", file], { stdin: bytes });
    assert.deepEqual(new Uint8Array(readFileSync(file)), bytes);
  });

  test("is a file", async () => {
    const dir = directory();
    const input = path.join(dir, "in");
    writeFileSync(input, "from a file\n");
    assert.equal(
      await capture(["/bin/cat"], { stdin: { file: input } }),
      "from a file",
    );
  });
});

describe("the environment", () => {
  test("is the parent's, unchanged", async () => {
    process.env.COG_TEST_INHERITED = "kept";
    onTestFinished(() => {
      delete process.env.COG_TEST_INHERITED;
    });
    assert.equal(
      await capture(["/bin/sh", "-c", 'printf %s "$COG_TEST_INHERITED"']),
      "kept",
    );
  });

  test("gains what env adds and loses nothing", async () => {
    process.env.COG_TEST_INHERITED = "kept";
    onTestFinished(() => {
      delete process.env.COG_TEST_INHERITED;
    });
    assert.equal(
      await capture(
        [
          "/bin/sh",
          "-c",
          'printf "%s %s" "$COG_TEST_INHERITED" "$COG_TEST_ADDED"',
        ],
        { env: { COG_TEST_ADDED: "added" } },
      ),
      "kept added",
    );
    assert.equal(process.env.COG_TEST_ADDED, undefined);
  });
});

describe("capture", () => {
  test("drops the newlines at the end, as $(...) does", async () => {
    assert.equal(await capture(["/usr/bin/printf", "a\nb\n\n\n"]), "a\nb");
    assert.equal(await capture(["/usr/bin/printf", ""]), "");
  });

  test("drops a byte order mark at the start, as a response's text() does", async () => {
    assert.equal(
      await capture(["/usr/bin/printf", "\\357\\273\\277a\\n"]),
      "a",
    );
  });

  test("takes linear time for a long run of newlines that is not at the end", async () => {
    const run = 150_000;
    const text = await capture([
      "/bin/sh",
      "-c",
      String.raw`head -c ${String(run)} /dev/zero | tr '\0' '\n'; printf x`,
    ]);
    assert.equal(text, `${"\n".repeat(run)}x`);
  });

  test("throws the status of a failing child", async () => {
    const error = await failure(() =>
      capture(["/bin/sh", "-c", "echo out; exit 4"]),
    );
    assert.ok(error instanceof CommandFailed);
    assert.equal(error.status, 4);
  });
});

describe("captureBytes", () => {
  test("returns the output byte for byte, newlines and invalid UTF-8 included", async () => {
    const bytes = await captureBytes([
      "/usr/bin/printf",
      "a\\n\\377\\000b\\n\\n",
    ]);
    assert.deepEqual([...bytes], [0x61, 0x0a, 0xff, 0x00, 0x62, 0x0a, 0x0a]);
  });

  test("a failing child is a CommandFailed", async () => {
    await assert.rejects(
      captureBytes(["/bin/sh", "-c", "echo out; exit 4"]),
      CommandFailed,
    );
  });

  test("a child that prints more than maxBytes is killed, and the message quotes nothing", async () => {
    const error = await failure(() =>
      captureBytes(["/usr/bin/yes", "secret"], {
        label: "guest",
        maxBytes: 1000,
      }),
    );
    assert.ok(error instanceof CogError);
    assert.equal(error.message, "guest printed too much");
    assert.equal(
      (
        await captureBytes(["/usr/bin/head", "-c", "1000", "/dev/zero"], {
          maxBytes: 1000,
        })
      ).length,
      1000,
    );
    await assert.rejects(
      captureBytes(["/usr/bin/head", "-c", "1001", "/dev/zero"], {
        label: "guest",
        maxBytes: 1000,
      }),
      { message: "guest printed too much" },
    );
  });

  test("a child that has not exited by the timeout is killed", async () => {
    const started = Date.now();
    await assert.rejects(
      captureBytes(["/bin/sleep", "30"], { label: "guest", timeout: 200 }),
      { message: "guest did not finish in time" },
    );
    assert.ok(Date.now() - started < 10_000);
    assert.deepEqual(
      [...(await captureBytes(["/usr/bin/printf", "ok"], { timeout: 10_000 }))],
      [0x6f, 0x6b],
    );
  });

  test("a timeout does not wait for a grandchild that holds the pipe open", async () => {
    const started = Date.now();
    await assert.rejects(
      captureBytes(["/bin/sh", "-c", "sleep 6 & wait"], {
        label: "guest",
        quiet: true,
        timeout: 200,
      }),
      { message: "guest did not finish in time" },
    );
    assert.ok(Date.now() - started < 4000);
  });

  test("a timeout does not wait for a grandchild that holds the pipe after the child exited", async () => {
    const started = Date.now();
    await assert.rejects(
      captureBytes(["/bin/sh", "-c", "sleep 2 & exit 0"], {
        label: "guest",
        quiet: true,
        timeout: 200,
      }),
      { message: "guest did not finish in time" },
    );
    assert.ok(Date.now() - started < 1500);
  });

  test("with stderrBytes a failing child's standard error is cut and cleaned, and none of it reaches the terminal", async () => {
    const noisy = (status: number): string => `
      import { writeSync } from "node:fs";
      writeSync(2, Buffer.from([0x6f, 0x6e, 0x65, 0x1b, 0x5d, 0x30, 0x3b, 0x78, 0x07, 0x0a]));
      writeSync(2, "A".repeat(5000));
      process.exit(${String(status)});
    `;
    const script = `
      import { captureBytes } from ${JSON.stringify(path.resolve(import.meta.dir, "proc.ts"))};
      const noisy = ${JSON.stringify([0, 3].map(noisy))};
      for (const [index, label] of ["fine", "guest"].entries()) {
        try {
          await captureBytes([process.execPath, "-e", noisy[index]], { label, stderrBytes: 20 });
          console.log(label + " succeeded");
        } catch (error) {
          console.log("caught " + error.message);
        }
      }
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    assert.equal(out, "fine succeeded\ncaught guest failed with status 3\n");
    assert.equal(err, "guest: one?]0;x?\nguest: AAAAAAAAAA\n");
    assert.equal(status, 0);
  });

  test("a child that is killed for its limits has its standard error shown too, and a large one does not stall", async () => {
    const shown = captureOutput();
    await assert.rejects(
      captureBytes(["/bin/sh", "-c", "echo diag >&2; sleep 30"], {
        label: "guest",
        timeout: 1000,
        stderrBytes: 100,
      }),
      { message: "guest did not finish in time" },
    );
    assert.deepEqual(shown.err, ["guest: diag\n"]);
    shown.err.length = 0;
    assert.equal(
      new TextDecoder().decode(
        await captureBytes(
          ["/bin/sh", "-c", "head -c 300000 /dev/zero >&2; printf ok"],
          { stderrBytes: 10, timeout: 20_000 },
        ),
      ),
      "ok",
    );
    assert.deepEqual(shown.err, []);
  });

  test("a signal that was recorded wins over a limit", async () => {
    signals.install();
    onTestFinished(() => {
      signals.uninstall();
    });
    const reading = captureBytes(["/usr/bin/yes"], { maxBytes: 1000 });
    process.emit("SIGINT", "SIGINT");
    await assert.rejects(reading, Interrupted);
  });
});

describe("capture and unhandled rejections", () => {
  test("a failed read of standard output leaves no rejection unobserved", async () => {
    const script = `
      import { capture } from ${JSON.stringify(path.resolve(import.meta.dir, "proc.ts"))};
      const original = ReadableStreamDefaultReader.prototype.read;
      ReadableStreamDefaultReader.prototype.read = () =>
        Promise.reject(new Error("read failed"));
      const marker = ${JSON.stringify(path.join(os.tmpdir(), `cog-capture-${String(process.pid)}`))};
      try {
        await capture(["/bin/sh", "-c", 'sleep 0.2; : > "$1"', "sh", marker]);
      } catch (error) {
        console.log("caught " + error.message);
      }
      console.log(await Bun.file(marker).exists() ? "child ended" : "child running");
      await Bun.file(marker).delete();
      ReadableStreamDefaultReader.prototype.read = original;
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    assert.equal(err, "");
    assert.equal(out, "caught read failed\nchild ended\n");
    assert.equal(status, 0);
  });
});

describe("pipe", () => {
  const consume = (file: string): string[] => [
    "/bin/sh",
    "-c",
    'cat > "$1"',
    "sh",
    file,
  ];

  test("carries the producer's output to the consumer", async () => {
    const file = path.join(directory(), "out");
    await pipe(["/usr/bin/printf", "hello\\000\\377"], consume(file));
    assert.deepEqual(
      new Uint8Array(readFileSync(file)),
      Uint8Array.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0xff]),
    );
  });

  test("fails when the consumer fails", async () => {
    const error = await failure(() =>
      pipe(
        ["/usr/bin/printf", "x"],
        ["/bin/sh", "-c", "cat >/dev/null; exit 6"],
      ),
    );
    assert.ok(error instanceof CommandFailed);
    assert.equal(error.status, 6);
  });

  test("fails when the producer fails, as pipefail does", async () => {
    const file = path.join(directory(), "out");
    const error = await failure(() =>
      pipe(["/bin/sh", "-c", "printf x; exit 9"], consume(file), {
        producer: { label: "tar" },
      }),
    );
    assert.ok(error instanceof CommandFailed);
    assert.equal(error.status, 9);
    assert.equal(error.message, "tar failed with status 9");
  });

  test("reports the consumer's status when both fail", async () => {
    const error = await failure(() =>
      pipe(
        ["/bin/sh", "-c", "exit 9"],
        ["/bin/sh", "-c", "cat >/dev/null; exit 6"],
      ),
    );
    assert.ok(error instanceof CommandFailed);
    assert.equal(error.status, 6);
  });
});

describe("signals", () => {
  test("a child's signal can arrive before the parent's signal handler", async () => {
    signals.install();
    const error = await failure(() =>
      capture(["/bin/sh", "-c", "kill -HUP $$"]),
    );
    assert.ok(error instanceof Interrupted);
    assert.equal(error.status, 129);
    assert.equal(signals.status, 129);
  });

  describe("a hangup that is ready when a child dies of SIGPIPE", () => {
    const hangupThenSigpipe = "sleep 0.1; kill -HUP $PPID; kill -PIPE $$";

    afterEach(async () => {
      // A failing test leaves its hangup queued for the next one.
      await new Promise((resolve) => setImmediate(resolve));
    });

    // The loop is held in a setImmediate callback, which runs after a tick has
    // drained the signal queue and before the poll that reports the child's
    // death, so the hangup and the death are both pending when that poll runs.
    async function holdTheLoop(): Promise<void> {
      await new Promise<void>((resolve) => {
        setImmediate(() => {
          Bun.sleepSync(300);
          resolve();
        });
      });
    }

    test.each([
      ["run", () => run(["/bin/sh", "-c", hangupThenSigpipe], { quiet: true })],
      [
        "runStatus",
        () => runStatus(["/bin/sh", "-c", hangupThenSigpipe], { quiet: true }),
      ],
      ["capture", () => capture(["/bin/sh", "-c", hangupThenSigpipe])],
      [
        "pipe",
        () =>
          pipe(["/bin/sh", "-c", hangupThenSigpipe], ["/usr/bin/true"], {
            producer: { quiet: true },
            consumer: { quiet: true },
          }),
      ],
    ] as const)("%s ends as interrupted", async (_name, start) => {
      signals.install();
      const running = failure(start);
      await holdTheLoop();
      const error = await running;
      assert.ok(error instanceof Interrupted, String(error));
      assert.equal(error.status, 129);
    });
  });

  test("settle records a hangup that arrives after the tick took its signals", async () => {
    signals.install();
    // This callback runs in the same batch of immediates as settle's first
    // turn, after the tick has taken the signals that reached it.
    setImmediate(() => {
      process.kill(process.pid, "SIGHUP");
    });
    await signals.settle();
    const status = signals.status;
    // A hangup that settle missed is still queued, and would otherwise reach
    // the next test.
    for (let turn = 0; turn < 2; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(status, 129);
  });

  test("a signal lets the running child finish, then ends the next call", async () => {
    signals.install();
    const started = performance.now();
    const running = run(["/bin/sh", "-c", "sleep 0.3"]);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    process.emit("SIGTERM", "SIGTERM");
    const error = await failure(() => running);
    assert.ok(error instanceof Interrupted);
    assert.equal(error.status, 143);
    assert.ok(performance.now() - started >= 250);
    assert.equal(error.childStatus, 0);
    assert.equal(signals.status, 143);
    const next = await failure(() => run(["/usr/bin/true"]));
    assert.ok(next instanceof Interrupted);
    assert.equal(next.childStatus, undefined);
    assert.throws(() => {
      signals.check();
    }, Interrupted);
  });

  test("a recorded signal wins over a child status that cannot be read", async () => {
    const signalNumbers = constants.signals as Record<string, number>;
    const usr2 = signalNumbers.SIGUSR2;
    assert.ok(usr2 !== undefined);
    delete signalNumbers.SIGUSR2;
    onTestFinished(() => {
      signalNumbers.SIGUSR2 = usr2;
    });
    signals.install();
    const running = failure(() =>
      runStatus(["/bin/sh", "-c", "sleep 0.2; kill -USR2 $$"]),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    process.emit("SIGTERM", "SIGTERM");
    const error = await running;
    assert.ok(error instanceof Interrupted);
    assert.equal(error.status, 143);
  });

  test.each([
    ["exits 0", "exit 0", 0],
    ["exits 3", "exit 3", 3],
    ["dies of the signal", "kill -TERM $$", 143],
  ] as const)(
    "a signal ends a child that %s as Interrupted with the child's status",
    async (_, script, childStatus) => {
      signals.install();
      const running = failure(() =>
        run(["/bin/sh", "-c", `sleep 0.2; ${script}`]),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 50);
      });
      process.emit("SIGTERM", "SIGTERM");
      const error = await running;
      assert.ok(error instanceof Interrupted);
      assert.equal(error.status, 143);
      assert.equal(error.childStatus, childStatus);
    },
  );

  test.each([
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGQUIT", 131],
    ["SIGTERM", 143],
  ] as const)(
    "%s is status %i, and the first signal's status stays",
    (name, status) => {
      signals.install();
      process.emit(name, name);
      assert.equal(signals.status, status);
      process.emit("SIGHUP", "SIGHUP");
      assert.equal(signals.status, status);
    },
  );

  test("a signal rejects an await that has no child to wait for", async () => {
    signals.install();
    const { promise: never } = Promise.withResolvers<never>();
    const waiting = signals.race(never);
    process.emit("SIGINT", "SIGINT");
    const error = await failure(() => waiting);
    assert.ok(error instanceof Interrupted);
    assert.equal(error.status, 130);
  });

  test("race observes the rejection of work that a recorded signal abandons", async () => {
    signals.install();
    process.emit("SIGINT", "SIGINT");
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", record);
    try {
      const work = Promise.withResolvers<never>();
      const error = await failure(() => signals.race(work.promise));
      assert.ok(error instanceof Interrupted);
      work.reject(new Error("late"));
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("unhandledRejection", record);
    }
    assert.deepEqual(unhandled, []);
  });

  test("race passes the result through when nothing arrives", async () => {
    signals.install();
    assert.equal(await signals.race(Promise.resolve(5)), 5);
    assert.equal(signals.status, null);
  });

  test("uninstalling forgets the signal and removes the handlers", async () => {
    signals.install();
    process.emit("SIGINT", "SIGINT");
    signals.uninstall();
    assert.equal(signals.status, null);
    assert.equal(process.listenerCount("SIGINT"), 0);
    await run(["/usr/bin/true"]);
  });
});

describe("replace", () => {
  const script = (code: string): string[] => [
    process.execPath,
    "-e",
    `const { replace } = await import(process.env.COG_TEST_PROC); ${code}`,
  ];
  const proc = path.join(import.meta.dirname, "proc.ts");

  test("keeps the PID, the argv and the environment", async () => {
    const child = Bun.spawn(
      script(
        'replace(["/bin/sh", "-c", "printf \\"%s %s\\" \\"$$\\" \\"$COG_TEST_PROC\\""]);',
      ),
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        env: { ...process.env, COG_TEST_PROC: proc },
      },
    );
    const output = await new Response(child.stdout).text();
    assert.equal(await child.exited, 0);
    assert.equal(output, `${String(child.pid)} ${proc}`);
  });

  test("passes the status of the new program", async () => {
    const child = Bun.spawn(script('replace(["/bin/sh", "-c", "exit 12"]);'), {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, COG_TEST_PROC: proc },
    });
    assert.equal(await child.exited, 12);
  });

  test("refuses a path that is not absolute", async () => {
    const { replace } = await import("./proc.ts");
    assert.throws(
      () => replace(["sh", "-c", "true"]),
      (error: unknown) =>
        error instanceof CogError &&
        error.message === "cannot replace the process without an absolute path",
    );
  });
});
