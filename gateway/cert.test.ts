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
import { spawn, spawnSync } from "node:child_process";
import {
  createPrivateKey,
  generateKeyPairSync,
  X509Certificate,
} from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, test } from "bun:test";
import { ensureCertificates, type Certificates } from "./cert.ts";

const files = ["ca.pem", "ca-key.pem", "github.pem", "github-key.pem"];
const serverAuth = "1.3.6.1.5.5.7.3.1";

const certModule = path.join(import.meta.dirname, "cert.ts");

function withDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-cert-"));
  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

let issuedDirectory = "";

beforeAll(() => {
  issuedDirectory = mkdtempSync(path.join(tmpdir(), "cog-cert-issued-"));
  ensureCertificates(issuedDirectory);
});

afterAll(() => {
  rmSync(issuedDirectory, { recursive: true, force: true });
});

function withIssued(run: (directory: string) => void): void {
  withDirectory((directory) => {
    cpSync(issuedDirectory, directory, { recursive: true });
    run(directory);
  });
}

function openssl(...arguments_: string[]): void {
  const result = spawnSync("openssl", arguments_, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

function realOpenssl(): string {
  const real = spawnSync("sh", ["-c", "command -v openssl"], {
    encoding: "utf8",
  }).stdout.trim();
  assert.notEqual(real, "");
  return real;
}

function read(directory: string, name: string): string {
  return readFileSync(path.join(directory, name), "utf8");
}

function snapshot(directory: string, names = files): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => [
      [name, read(directory, name)],
      [`${name} mtime`, String(statSync(path.join(directory, name)).mtimeMs)],
    ]),
  );
}

function assertConsistent(certificates: Certificates): void {
  const result = spawnSync(
    "openssl",
    ["verify", "-CAfile", certificates.ca, certificates.cert],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const authority = new X509Certificate(readFileSync(certificates.ca));
  assert.ok(
    authority.checkPrivateKey(
      createPrivateKey(
        readFileSync(path.join(path.dirname(certificates.ca), "ca-key.pem")),
      ),
    ),
    "the CA key does not match the CA certificate",
  );
  const leaf = new X509Certificate(readFileSync(certificates.cert));
  assert.ok(
    leaf.checkPrivateKey(createPrivateKey(readFileSync(certificates.key))),
    "the leaf key does not match the leaf certificate",
  );
  assert.equal(
    leaf.subjectAltName,
    "DNS:github.com, DNS:api.github.com, DNS:api.anthropic.com, DNS:api.fireworks.ai, DNS:chatgpt.com",
  );
  assert.deepEqual(leaf.keyUsage, [serverAuth]);
  assert.equal(leaf.publicKey.asymmetricKeyDetails?.modulusLength, 3072);
}

function assertKeysPrivate(directory: string): void {
  for (const name of ["ca-key.pem", "github-key.pem"]) {
    assert.equal(
      statSync(path.join(directory, name)).mode & 0o777,
      0o600,
      name,
    );
  }
}

function strays(directory: string): string[] {
  return readdirSync(directory).filter(
    (name) => ![...files, "ca.srl"].includes(name),
  );
}

function daysLeft(directory: string): number {
  const leaf = new X509Certificate(read(directory, "github.pem"));
  return (leaf.validToDate.getTime() - Date.now()) / 86_400_000;
}

function issueLeaf(directory: string, days: number): void {
  const request = path.join(directory, "short.csr");
  openssl(
    "req",
    "-new",
    "-key",
    path.join(directory, "github-key.pem"),
    "-subj",
    "/CN=github.com",
    "-out",
    request,
  );
  openssl(
    "x509",
    "-req",
    "-in",
    request,
    "-CA",
    path.join(directory, "ca.pem"),
    "-CAkey",
    path.join(directory, "ca-key.pem"),
    "-CAserial",
    path.join(directory, "ca.srl"),
    "-CAcreateserial",
    "-days",
    String(days),
    "-out",
    path.join(directory, "github.pem"),
  );
  rmSync(request);
}

// OpenSSL 3 adds a Subject Key Identifier and an Authority Key Identifier
// unless told not to; LibreSSL never does and rejects "none".
function isLibreSSL(): boolean {
  return spawnSync("openssl", ["version"], {
    encoding: "utf8",
  }).stdout.startsWith("LibreSSL");
}

function identifierLines(
  identifiers: boolean | "subject-only" | "authority-only",
): string {
  const withheld = isLibreSSL() ? "" : "none";
  const subject =
    identifiers === true || identifiers === "subject-only" ? "hash" : withheld;
  const authority =
    identifiers === true || identifiers === "authority-only"
      ? "keyid"
      : withheld;
  return `${subject === "" ? "" : `subjectKeyIdentifier=${subject}\n`}${authority === "" ? "" : `authorityKeyIdentifier=${authority}\n`}`;
}

function issueLeafNamed(
  directory: string,
  names: string[],
  days = 365,
  identifiers: boolean | "subject-only" | "authority-only" = true,
): void {
  const request = path.join(directory, "named.csr");
  const extensions = path.join(directory, "named.ext");
  openssl(
    "req",
    "-new",
    "-key",
    path.join(directory, "github-key.pem"),
    "-subj",
    "/CN=github.com",
    "-out",
    request,
  );
  writeFileSync(
    extensions,
    `subjectAltName=${names.map((name) => `DNS:${name}`).join(",")}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n${identifierLines(identifiers)}`,
  );
  openssl(
    "x509",
    "-req",
    "-in",
    request,
    "-CA",
    path.join(directory, "ca.pem"),
    "-CAkey",
    path.join(directory, "ca-key.pem"),
    "-CAserial",
    path.join(directory, "ca.srl"),
    "-CAcreateserial",
    "-days",
    String(days),
    "-sha256",
    "-extfile",
    extensions,
    "-out",
    path.join(directory, "github.pem"),
  );
  rmSync(request);
  rmSync(extensions);
}

function strictlyVerifies(directory: string): boolean {
  return (
    spawnSync(
      "openssl",
      [
        "verify",
        "-x509_strict",
        "-CAfile",
        path.join(directory, "ca.pem"),
        path.join(directory, "github.pem"),
      ],
      { encoding: "utf8" },
    ).status === 0
  );
}

function issueBareAuthority(directory: string): void {
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:3072",
    "-nodes",
    "-keyout",
    path.join(directory, "ca-key.pem"),
    "-out",
    path.join(directory, "ca.pem"),
    "-days",
    "3650",
    "-sha256",
    "-subj",
    "/CN=cog",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
    ...(isLibreSSL() ? [] : ["-addext", "subjectKeyIdentifier=none"]),
  );
  chmodSync(path.join(directory, "ca-key.pem"), 0o600);
  issueLeafNamed(directory, everyName, 365, false);
}

function listing(directory: string): string[] {
  return readdirSync(directory).toSorted((a, b) => a.localeCompare(b));
}

function refused(directory: string): Error {
  const names = listing(directory);
  const before = snapshot(directory, names);
  let thrown: unknown;
  try {
    ensureCertificates(directory);
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, "ensureCertificates did not throw");
  assert.deepEqual(listing(directory), names);
  assert.deepEqual(snapshot(directory, names), before);
  return thrown;
}

function assertKeyUnparseable(directory: string): void {
  const error = refused(directory);
  assert.equal(
    error.message,
    `gateway TLS key ${path.join(directory, "github-key.pem")} cannot be parsed as a private key; remove it and ${path.join(directory, "github.pem")} to issue a new pair`,
  );
  assert.ok(error.cause instanceof Error);
}

function assertKeyMissing(directory: string): void {
  assert.equal(
    refused(directory).message,
    `gateway TLS key is missing; remove ${path.join(directory, "github.pem")} to issue a new pair`,
  );
}

test("a fresh directory gets a CA and a leaf that chains to it, with private keys", () => {
  withDirectory((directory) => {
    const certificates = ensureCertificates(directory);
    assert.deepEqual(certificates, {
      ca: path.join(directory, "ca.pem"),
      cert: path.join(directory, "github.pem"),
      key: path.join(directory, "github-key.pem"),
    });
    assertConsistent(certificates);
    assertKeysPrivate(directory);
    assert.ok(daysLeft(directory) > 360);
    assert.deepEqual(strays(directory), []);
  });
});

test("a valid CA and leaf are reused without rewriting any file", () => {
  withIssued((directory) => {
    const before = snapshot(directory);
    const first = ensureCertificates(directory);
    assert.deepEqual(ensureCertificates(directory), first);
    assert.deepEqual(snapshot(directory), before);
    assertConsistent(first);
    assertKeysPrivate(directory);
  });
});

const everyName = [
  "github.com",
  "api.github.com",
  "api.anthropic.com",
  "api.fireworks.ai",
  "chatgpt.com",
];

test("a leaf with more than half of its year left is reused", () => {
  withIssued((directory) => {
    issueLeafNamed(directory, everyName, 184);
    const before = snapshot(directory);
    assertConsistent(ensureCertificates(directory));
    assert.deepEqual(snapshot(directory), before);
  });
});

test("a leaf inside the renewal window is reissued under the same CA", () => {
  withIssued((directory) => {
    issueLeafNamed(directory, everyName, 181);
    assert.ok(daysLeft(directory) < 182);
    const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
    const certificates = ensureCertificates(directory);
    assert.deepEqual(snapshot(directory, ["ca.pem", "ca-key.pem"]), authority);
    assert.ok(daysLeft(directory) > 360);
    assertConsistent(certificates);
    assertKeysPrivate(directory);
  });
});

for (const names of [
  ["github.com", "api.github.com"],
  ["github.com", "api.github.com", "other.example"],
  ["github.com", "api.github.com", "api.anthropic.com"],
  ["github.com", "api.github.com", "api.fireworks.ai"],
  ["github.com", "api.github.com", "api.anthropic.com", "api.fireworks.ai"],
  ["github.com", "api.github.com", "chatgpt.com"],
  ["github.com", "api.anthropic.com"],
  ["api.github.com", "api.anthropic.com"],
  ["other.example"],
  ["api.anthropic.com"],
]) {
  test(`a leaf that names only ${names.join(", ")} is reissued once, under the same CA`, () => {
    withIssued((directory) => {
      issueLeafNamed(directory, names);
      assert.ok(daysLeft(directory) > 360);
      const before = read(directory, "github.pem");
      const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
      const certificates = ensureCertificates(directory);
      assert.deepEqual(
        snapshot(directory, ["ca.pem", "ca-key.pem"]),
        authority,
      );
      assert.notEqual(read(directory, "github.pem"), before);
      assertConsistent(certificates);
      assertKeysPrivate(directory);
      const issued = snapshot(directory);
      assert.deepEqual(ensureCertificates(directory), certificates);
      assert.deepEqual(snapshot(directory), issued);
      assert.deepEqual(strays(directory), []);
    });
  });
}

test("a leaf with no names at all is reissued under the same CA", () => {
  withIssued((directory) => {
    issueLeaf(directory, 365);
    assert.ok(daysLeft(directory) > 360);
    const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
    assertConsistent(ensureCertificates(directory));
    assert.deepEqual(snapshot(directory, ["ca.pem", "ca-key.pem"]), authority);
  });
});

test("a leaf that names more than the required hosts is kept as it is", () => {
  withIssued((directory) => {
    issueLeafNamed(directory, [
      "github.com",
      "api.github.com",
      "api.anthropic.com",
      "api.fireworks.ai",
      "chatgpt.com",
      "other.example",
      "extra.example",
    ]);
    const before = snapshot(directory);
    const certificates = ensureCertificates(directory);
    assert.deepEqual(snapshot(directory), before);
    assert.equal(certificates.cert, path.join(directory, "github.pem"));
  });
});

test("a missing leaf is issued from the existing CA", () => {
  withIssued((directory) => {
    const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
    rmSync(path.join(directory, "github.pem"));
    const certificates = ensureCertificates(directory);
    assert.deepEqual(snapshot(directory, ["ca.pem", "ca-key.pem"]), authority);
    assertConsistent(certificates);
    assertKeysPrivate(directory);
  });
});

test("a leaf without its key is an error that names the file to remove and nothing is rewritten", () => {
  withIssued((directory) => {
    rmSync(path.join(directory, "github-key.pem"));
    assertKeyMissing(directory);
  });
});

test("an unparseable leaf key is an error that names the files to remove, and removing them issues a new pair under the same CA", () => {
  withIssued((directory) => {
    const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
    const key = read(directory, "github-key.pem");
    for (const content of [key.slice(0, 400), "", "not a key\n"]) {
      writeFileSync(path.join(directory, "github-key.pem"), content);
      assertKeyUnparseable(directory);
    }
    rmSync(path.join(directory, "github-key.pem"));
    rmSync(path.join(directory, "github.pem"));
    const certificates = ensureCertificates(directory);
    assert.deepEqual(snapshot(directory, ["ca.pem", "ca-key.pem"]), authority);
    assertConsistent(certificates);
    assertKeysPrivate(directory);
  });
});

test("an unparseable leaf key is an error even when the leaf is due for renewal", () => {
  withIssued((directory) => {
    issueLeaf(directory, 1);
    assert.ok(daysLeft(directory) < 30);
    writeFileSync(path.join(directory, "github-key.pem"), "not a key\n");
    assertKeyUnparseable(directory);
  });
});

test("a key that is not the leaf's is replaced together with the leaf", () => {
  withIssued((directory) => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    writeFileSync(
      path.join(directory, "github-key.pem"),
      privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 },
    );
    assertConsistent(ensureCertificates(directory));
    assertKeysPrivate(directory);
  });
});

test("half of a CA pair is an error that names the file to remove, and nothing is regenerated", () => {
  withIssued((directory) => {
    for (const [present, missing] of [
      ["ca-key.pem", "ca.pem"],
      ["ca.pem", "ca-key.pem"],
    ] as const) {
      const saved = read(directory, missing);
      rmSync(path.join(directory, missing));
      const names = files.filter((name) => name !== missing);
      const before = snapshot(directory, names);
      assert.throws(() => ensureCertificates(directory), {
        message: `gateway CA files are incomplete: ${present} exists without ${missing}; remove ${path.join(directory, present)} to issue a new CA`,
      });
      assert.deepEqual(snapshot(directory, names), before);
      assert.ok(!existsSync(path.join(directory, missing)));
      writeFileSync(path.join(directory, missing), saved);
    }
  });
});

test("deleting the CA files issues a new CA and a leaf that chains to it", () => {
  withIssued((directory) => {
    const first = ensureCertificates(directory);
    const authority = read(directory, "ca.pem");
    rmSync(first.ca);
    rmSync(path.join(directory, "ca-key.pem"));
    const second = ensureCertificates(directory);
    assert.deepEqual(second, first);
    assert.notEqual(read(directory, "ca.pem"), authority, "CA was not renewed");
    assertConsistent(second);
    assertKeysPrivate(directory);
  });
});

test("a failed reissue keeps the previous pair and leaves no work files", () => {
  withIssued((directory) => {
    issueLeaf(directory, 1);
    writeFileSync(path.join(directory, "ca-key.pem"), "");
    const before = snapshot(directory);
    assert.throws(() => ensureCertificates(directory), /openssl failed/);
    assert.deepEqual(snapshot(directory), before);
    assert.deepEqual(strays(directory), []);
  });
});

test("an openssl that cannot run is an error and the pair is kept", () => {
  withIssued((directory) => {
    const before = snapshot(directory);
    const originalPath = process.env.PATH;
    process.env.PATH = directory;
    try {
      assert.throws(
        () => ensureCertificates(directory),
        /openssl x509 did not finish/,
      );
    } finally {
      process.env.PATH = originalPath;
    }
    assert.deepEqual(snapshot(directory), before);
  });
});

test("a leaf that does not verify once it is issued is an error", () => {
  withDirectory((directory) => {
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path.join(directory, "ca-key.pem"),
      "-out",
      path.join(directory, "ca.pem"),
      "-subj",
      "/CN=cannot-sign",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,digitalSignature",
      "-addext",
      "subjectKeyIdentifier=hash",
    );
    assert.throws(
      () => ensureCertificates(directory),
      /does not verify against the gateway CA/,
    );
    assert.ok(!existsSync(path.join(directory, "github.pem")));
    assert.ok(!existsSync(path.join(directory, "github-key.pem")));
  });
});

test("a fresh directory whose path contains a dot keeps the serial file inside it", () => {
  withDirectory((parent) => {
    // LibreSSL's default serial file is the CA path cut at its first dot plus
    // ".srl". A relative path makes that dot the one in ".config", so the
    // stray file lands in the parent.
    const original = process.cwd();
    process.chdir(parent);
    try {
      const directory = path.join(".config", "cog");
      assertConsistent(ensureCertificates(directory));
      assert.ok(existsSync(path.join(directory, "ca.srl")));
      assert.deepEqual(readdirSync(parent), [".config"]);
    } finally {
      process.chdir(original);
    }
  });
});

// The launchd service resolves LibreSSL, which leaves a key at the umask's
// mode and names a default serial file by cutting the CA path at its first
// dot, but other openssl builds do neither.
const libreSslDefaults = (real: string): string => `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";

const args = process.argv.slice(2);
if (args.includes("-req") && !args.includes("-CAserial")) {
  args.push("-CAserial", args[args.indexOf("-CA") + 1].split(".")[0] + ".srl");
}
const { status, error } = spawnSync(${JSON.stringify(real)}, args, { stdio: "inherit" });
if (error) throw error;
if (status === 0 && args.includes("-keyout")) {
  chmodSync(args[args.indexOf("-keyout") + 1], 0o644);
}
process.exit(status ?? 1);
`;

test("private keys and an in-directory serial file do not depend on openssl's defaults", () => {
  const shims = mkdtempSync(path.join(tmpdir(), "cog-cert-libressl-"));
  const originalPath = process.env.PATH;
  writeFileSync(path.join(shims, "openssl"), libreSslDefaults(realOpenssl()), {
    mode: 0o755,
  });
  process.env.PATH = `${shims}${path.delimiter}${originalPath ?? ""}`;
  try {
    withDirectory((parent) => {
      const original = process.cwd();
      process.chdir(parent);
      try {
        const directory = path.join(".config", "cog");
        assertConsistent(ensureCertificates(directory));
        assertKeysPrivate(directory);
        assert.ok(existsSync(path.join(directory, "ca.srl")));
        assert.deepEqual(readdirSync(parent), [".config"]);
      } finally {
        process.chdir(original);
      }
    });
  } finally {
    process.env.PATH = originalPath;
    rmSync(shims, { recursive: true, force: true });
  }
});

// OpenSSL 3 adds the key identifiers by default, and the build that the
// launchd service resolves does not, so a request that leaves them to the
// defaults passes here and fails there.
const withoutDefaultIdentifiers = (
  real: string,
): string => String.raw`#!${process.execPath}
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const asked = (text) => text.includes("subjectKeyIdentifier=");
if (args[0] === "req" && args.includes("-x509") && !args.some(asked)) {
  args.push("-addext", "subjectKeyIdentifier=none");
}
if (args[0] === "x509" && args.includes("-req")) {
  const index = args.indexOf("-extfile") + 1;
  let text = readFileSync(args[index], "utf8");
  for (const name of ["subjectKeyIdentifier", "authorityKeyIdentifier"]) {
    if (!text.includes(name + "=")) text += name + "=none\n";
  }
  writeFileSync(args[index] + ".defaults", text);
  args[index] += ".defaults";
}
const { status, error } = spawnSync(${JSON.stringify(real)}, args, { stdio: "inherit" });
if (error) throw error;
process.exit(status ?? 1);
`;

test("the key identifiers are asked for and not left to openssl's defaults", () => {
  const shims = mkdtempSync(path.join(tmpdir(), "cog-cert-defaults-"));
  const originalPath = process.env.PATH;
  if (!isLibreSSL()) {
    writeFileSync(
      path.join(shims, "openssl"),
      withoutDefaultIdentifiers(realOpenssl()),
      { mode: 0o755 },
    );
  }
  process.env.PATH = `${shims}${path.delimiter}${originalPath ?? ""}`;
  try {
    withDirectory((directory) => {
      ensureCertificates(directory);
      const subject = identifier(
        path.join(directory, "ca.pem"),
        "Subject Key Identifier",
      );
      assert.match(subject, /^[0-9A-F:]{20,}$/u);
      assert.match(
        identifier(
          path.join(directory, "github.pem"),
          "Subject Key Identifier",
        ),
        /^[0-9A-F:]{20,}$/u,
      );
      assert.equal(
        identifier(
          path.join(directory, "github.pem"),
          "Authority Key Identifier",
        ),
        subject,
      );
      assert.ok(strictlyVerifies(directory));
    });
  } finally {
    process.env.PATH = originalPath;
    rmSync(shims, { recursive: true, force: true });
  }
});

test("a lock left by a crashed run is an error that names the lock, and nothing is rewritten", () => {
  withIssued((directory) => {
    issueLeaf(directory, 1);
    const lock = path.join(directory, ".lock");
    mkdirSync(lock);
    const names = listing(directory);
    const before = snapshot(directory);
    assert.throws(
      () => ensureCertificates(directory, 200),
      (error: Error) => error.message.includes(`remove ${lock}`),
    );
    assert.deepEqual(listing(directory), names);
    assert.deepEqual(snapshot(directory), before);
  });
});

test("a valid pair is returned without taking the lock", () => {
  withIssued((directory) => {
    mkdirSync(path.join(directory, ".lock"));
    assertConsistent(ensureCertificates(directory, 200));
  });
});

// Without the lock, the shim's waits make runs that do not exclude each other
// end with a leaf its CA did not sign, whatever their timing.
const recordingOpenssl = `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const { REAL_OPENSSL: real, RECORDS: records, SECRETS: secrets } = process.env;
const sleep = (milliseconds) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
const claim = (name) => {
  for (let rank = 0; ; rank++) {
    try {
      mkdirSync(path.join(records, name + "-" + String(rank)));
      return rank;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
};
const waitFor = (condition) => {
  const deadline = Date.now() + 30_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("the other run never arrived");
    sleep(20);
  }
};
const unlocked = () => !existsSync(path.join(secrets, ".lock"));
const execute = () => {
  const status = spawnSync(real, args, { stdio: "inherit" }).status ?? 1;
  if (status !== 0) process.exit(status);
};

if (args[0] === "req" && args.includes("-x509")) {
  const rank = claim("authority");
  execute();
  if (rank > 0 && unlocked()) {
    waitFor(() => existsSync(path.join(records, "signed")));
  }
} else if (args[0] === "x509" && args.includes("-req")) {
  const rank = claim("signature");
  const ca = args[args.indexOf("-CA") + 1];
  const before = readFileSync(ca);
  execute();
  if (rank === 0) {
    mkdirSync(path.join(records, "signed"));
    if (unlocked()) waitFor(() => !readFileSync(ca).equals(before));
  }
} else {
  execute();
}
`;

const child = `
import { ensureCertificates } from ${JSON.stringify(certModule)};
const [directory, startAt] = process.argv.slice(1);
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Number(startAt) - Date.now()));
process.stdout.write(JSON.stringify(ensureCertificates(directory)));
`;

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runChild(
  directory: string,
  startAt: number,
  environment: NodeJS.ProcessEnv,
): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const subprocess = spawn(
      process.execPath,
      ["--input-type=module", "-e", child, directory, String(startAt)],
      { env: environment },
    );
    let stdout = "";
    let stderr = "";
    subprocess.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    subprocess.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    subprocess.on("error", reject);
    subprocess.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
}

test("overlapping first runs issue one CA and one leaf and all return them", async () => {
  const shims = mkdtempSync(path.join(tmpdir(), "cog-cert-shim-"));
  const directory = mkdtempSync(path.join(tmpdir(), "cog-cert-race-"));
  try {
    const records = path.join(shims, "records");
    mkdirSync(records);
    const shim = path.join(shims, "openssl");
    writeFileSync(shim, recordingOpenssl);
    chmodSync(shim, 0o755);
    const environment = {
      ...process.env,
      PATH: `${shims}${path.delimiter}${process.env.PATH ?? ""}`,
      REAL_OPENSSL: realOpenssl(),
      RECORDS: records,
      SECRETS: directory,
    };
    const startAt = Date.now() + 300;
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () =>
        runChild(directory, startAt, environment),
      ),
    );
    for (const outcome of outcomes) {
      assert.equal(outcome.status, 0, outcome.stderr);
    }
    assert.equal(new Set(outcomes.map((outcome) => outcome.stdout)).size, 1);
    assert.deepEqual(
      readdirSync(records)
        .filter((name) => name !== "signed")
        .toSorted((a, b) => a.localeCompare(b)),
      ["authority-0", "signature-0"],
    );
    const before = snapshot(directory);
    assertConsistent(ensureCertificates(directory));
    assert.deepEqual(snapshot(directory), before);
    assertKeysPrivate(directory);
    assert.deepEqual(strays(directory), []);
  } finally {
    rmSync(shims, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

test("the leaf key is renamed into place before the leaf certificate", () => {
  withIssued((directory) => {
    const cert = path.join(directory, "github.pem");
    const key = path.join(directory, "github-key.pem");
    const oldKey = read(directory, "github-key.pem");
    rmSync(cert);
    mkdirSync(cert);
    assert.throws(() => ensureCertificates(directory), { syscall: "rename" });
    assert.notEqual(readFileSync(key, "utf8"), oldKey);
    assert.deepEqual(strays(directory), []);
  });
});

test("a lock that cannot be created for a reason other than existing is an error", () => {
  withDirectory((directory) => {
    chmodSync(directory, 0o500);
    try {
      if (process.getuid?.() === 0) {
        assert.equal(
          ensureCertificates(directory, 200).ca,
          path.join(directory, "ca.pem"),
        );
        return;
      }
      assert.throws(() => ensureCertificates(directory, 200), {
        code: "EACCES",
        syscall: "mkdir",
        path: path.join(directory, ".lock"),
      });
    } finally {
      chmodSync(directory, 0o700);
    }
    assert.deepEqual(readdirSync(directory), []);
  });
});

test("a freshly issued set passes strict verification", () => {
  withDirectory((directory) => {
    ensureCertificates(directory);
    assert.ok(strictlyVerifies(directory));
  });
});

function identifier(certificate: string, name: string): string {
  const { stdout } = spawnSync(
    "openssl",
    ["x509", "-noout", "-text", "-in", certificate],
    { encoding: "utf8" },
  );
  const found = new RegExp(
    String.raw`X509v3 ${name}:[^\n]*\n\s+(?:keyid:)?([0-9A-Fa-f:]+)`,
    "u",
  ).exec(stdout);
  return found?.[1]?.toUpperCase() ?? "";
}

test("the leaf's Authority Key Identifier is the CA's Subject Key Identifier", () => {
  withIssued((directory) => {
    const subject = identifier(
      path.join(directory, "ca.pem"),
      "Subject Key Identifier",
    );
    assert.match(subject, /^[0-9A-F:]{20,}$/u);
    assert.equal(
      identifier(
        path.join(directory, "github.pem"),
        "Authority Key Identifier",
      ),
      subject,
    );
  });
});

test("a CA without a Subject Key Identifier is replaced, and the leaf with it", () => {
  withIssued((directory) => {
    issueBareAuthority(directory);
    const before = snapshot(directory, ["ca.pem", "ca-key.pem", "github.pem"]);
    const certificates = ensureCertificates(directory);
    const after = snapshot(directory, ["ca.pem", "ca-key.pem", "github.pem"]);
    assert.notEqual(after["ca.pem"], before["ca.pem"]);
    assert.notEqual(after["ca-key.pem"], before["ca-key.pem"]);
    assert.notEqual(after["github.pem"], before["github.pem"]);
    assert.ok(strictlyVerifies(directory));
    assertConsistent(certificates);
    assertKeysPrivate(directory);
    assert.deepEqual(strays(directory), []);
  });
});

test("a CA that openssl cannot read is an error that names the files to remove, and nothing is rewritten", () => {
  withIssued((directory) => {
    writeFileSync(path.join(directory, "ca.pem"), "not a certificate\n");
    const before = snapshot(directory);
    assert.throws(
      () => ensureCertificates(directory),
      (error: unknown) =>
        error instanceof Error &&
        error.message.startsWith(
          `openssl cannot read ${path.join(directory, "ca.pem")}: `,
        ) &&
        error.message.endsWith(
          `; remove ${path.join(directory, "ca.pem")} and ${path.join(directory, "ca-key.pem")} to issue a new CA`,
        ),
    );
    assert.deepEqual(snapshot(directory), before);
    assert.deepEqual(strays(directory), []);
  });
});

test("a leaf without key identifiers under a good CA is reissued and the CA is kept", () => {
  withIssued((directory) => {
    issueLeafNamed(directory, everyName, 365, false);
    const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
    const before = read(directory, "github.pem");
    const certificates = ensureCertificates(directory);
    assert.deepEqual(snapshot(directory, ["ca.pem", "ca-key.pem"]), authority);
    assert.notEqual(read(directory, "github.pem"), before);
    assert.ok(strictlyVerifies(directory));
    assertConsistent(certificates);
  });
});

test("a leaf with a Subject Key Identifier but no Authority Key Identifier is reissued and the CA is kept", () => {
  withIssued((directory) => {
    issueLeafNamed(directory, everyName, 365, "subject-only");
    const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
    const before = read(directory, "github.pem");
    const certificates = ensureCertificates(directory);
    assert.deepEqual(snapshot(directory, ["ca.pem", "ca-key.pem"]), authority);
    assert.notEqual(read(directory, "github.pem"), before);
    assertConsistent(certificates);
  });
});

test("a leaf with an Authority Key Identifier but no Subject Key Identifier is reissued and the CA is kept", () => {
  withIssued((directory) => {
    issueLeafNamed(directory, everyName, 365, "authority-only");
    const authority = snapshot(directory, ["ca.pem", "ca-key.pem"]);
    const before = read(directory, "github.pem");
    const certificates = ensureCertificates(directory);
    assert.deepEqual(snapshot(directory, ["ca.pem", "ca-key.pem"]), authority);
    assert.notEqual(read(directory, "github.pem"), before);
    assertConsistent(certificates);
  });
});

test("a set that passes strict verification is reused untouched", () => {
  withIssued((directory) => {
    const before = snapshot(directory);
    ensureCertificates(directory);
    assert.deepEqual(snapshot(directory), before);
  });
});
