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
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import http, {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from "node:http";
import { EventEmitter, once } from "node:events";
import https from "node:https";
import {
  connect,
  createServer as createNetServer,
  type Server,
  type Socket,
} from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  mock,
  type Mock,
  onTestFinished,
  spyOn,
  test,
} from "bun:test";
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { AppAuth } from "./auth.ts";
import { ensureCertificates } from "./cert.ts";
import { codexPlaceholderCredential } from "./models.ts";
import { Control } from "./control.ts";
import { compareCodeUnits } from "./policy.ts";
import { proxyUrl } from "./proxy.ts";
import { Secret } from "./secret.ts";
import { Gateway, readModel, sendBody } from "./server.ts";
import { macInstance, State, type Instance } from "./state.ts";

afterEach(() => {
  mock.restore();
});

const createHttpsServer = https.createServer;
const createHttpServer = http.createServer;

const idRef = (id: string): string => `refs/heads/cog/${id}/one`;
const pages = (repository: string): string =>
  `<https://api.github.com/${repository}/pulls?page=2>; rel="next", <https://api.github.com/${repository}/pulls?page=3>; rel="last"`;

function packet(line: string): Buffer {
  const body = Buffer.from(line);
  return Buffer.concat([
    Buffer.from((body.length + 4).toString(16).padStart(4, "0")),
    body,
  ]);
}

function send(
  socket: string,
  method: string,
  target: string,
  body: Buffer | Buffer[] = Buffer.alloc(0),
  host = "github.com",
  headers: Record<string, string> = {},
  agent: https.Agent | false = false,
): Promise<{
  status: number;
  type: string | undefined;
  body: string;
  headers: IncomingHttpHeaders;
}> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        socketPath: socket,
        servername: host,
        rejectUnauthorized: false,
        method,
        path: target,
        agent,
        headers: {
          host,
          ...(Array.isArray(body) ? {} : { "content-length": body.length }),
          authorization: "Bearer guest-token",
          cookie: "session=guest",
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            type: response.headers["content-type"],
            body: Buffer.concat(chunks).toString(),
            headers: response.headers,
          });
        });
      },
    );
    request.once("error", reject);
    if (Array.isArray(body)) {
      const [first = Buffer.alloc(0), ...rest] = body;
      request.write(first);
      // The pause makes the gateway read the first chunk on its own.
      setTimeout(() => {
        for (const chunk of rest) {
          request.write(chunk);
        }
        request.end();
      }, 20);
    } else {
      request.end(body);
    }
  });
}

interface Forwarded {
  target: string;
  authorization: string | undefined;
  cookie: string | undefined;
  contentEncoding: string | undefined;
  transferEncoding: string | undefined;
  body: Buffer;
}

const tokens = {
  alpha: "sk-ant-oat01-made-up-alpha-token",
  bravo: "sk-ant-oat01-made-up-bravo-token",
} as const;
const accountToken = tokens.alpha;

type PoolSpec = Record<string, string> | "missing" | "unset";

const throwaway = mkdtempSync(path.join(tmpdir(), "cog-cert-"));
const certificate = path.join(throwaway, "cert.pem");
const key = path.join(throwaway, "key.pem");

beforeAll(() => {
  const generated = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      certificate,
      "-days",
      "1",
      "-subj",
      "/CN=github.com",
      "-addext",
      "subjectAltName=DNS:github.com",
    ],
    { encoding: "utf8" },
  );
  assert.equal(generated.status, 0, generated.stderr);
});

afterAll(() => {
  rmSync(throwaway, { recursive: true, force: true });
});

// Undo functions run last-in-first-out. A gateway's stop() waits for open
// client connections, which only undo functions registered after it can close.
let teardown: AsyncDisposableStack | undefined;

function defer(undo: () => void | Promise<void>): void {
  if (!teardown) {
    const created = new AsyncDisposableStack();
    teardown = created;
    onTestFinished(() => {
      teardown = undefined;
      return created.disposeAsync();
    });
  }
  teardown.defer(undo);
}

function rawUpstream(connection: (socket: Socket) => void): Server & {
  closeAllConnections: () => void;
} {
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
    connection(socket);
  });
  return Object.assign(server, {
    closeAllConnections: () => {
      for (const socket of sockets) {
        socket.destroy();
      }
    },
  });
}

function writePool(directory: string, accounts: Record<string, string>): void {
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o700);
  for (const [name, token] of Object.entries(accounts)) {
    const file = path.join(directory, name);
    writeFileSync(file, `${token}\n`);
    chmodSync(file, 0o600);
  }
}

async function startGateway(
  upstreamOptions: {
    handler?: RequestListener;
    tls?: boolean;
    connection?: (socket: Socket) => void;
    githubOrigins?: boolean;
    grace?: number;
    deadline?: number;
    models?: {
      pool?: PoolSpec;
      anthropic?: string;
      fireworks?: string;
      fireworksKeyFile?: string;
      codex?: string;
      codexPool?: string;
      codexTokenEndpoint?: string;
      codexRevokeEndpoint?: string;
      upstreamIdleTimeout?: number;
      modelReadTimeout?: number;
    };
  } | null = null,
): Promise<{
  root: string;
  poolDirectory: string;
  origin: string;
  socket: string;
  instance: Instance;
  state: State;
  auth: AppAuth;
  gateway: Gateway;
  incoming: Forwarded[];
  listener: https.Server;
  created: Mock<typeof https.createServer>;
  closed: () => Promise<void>;
}> {
  const root = mkdtempSync(path.join(tmpdir(), "cog-server-"));
  defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const state = new State(path.join(root, "state"));
  defer(() => {
    if (state.db.isOpen) {
      state.close();
    }
  });
  const secretDirectory = path.join(root, "secrets");
  mkdirSync(secretDirectory);
  const auth = new AppAuth(secretDirectory);
  const incoming: Forwarded[] = [];
  const record: RequestListener = (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      incoming.push({
        target: request.url ?? "",
        authorization: request.headers.authorization,
        cookie: request.headers.cookie,
        contentEncoding: request.headers["content-encoding"],
        transferEncoding: request.headers["transfer-encoding"],
        body: Buffer.concat(chunks),
      });
      response
        .writeHead(request.url?.includes("/shields/private") ? 404 : 200, {
          link: pages("repositories/1296269"),
        })
        .end("ok");
    });
  };
  const serve = upstreamOptions?.handler ?? record;
  const upstream = upstreamOptions?.connection
    ? rawUpstream(upstreamOptions.connection)
    : upstreamOptions?.tls
      ? https.createServer(
          { cert: readFileSync(certificate), key: readFileSync(key) },
          serve,
        )
      : createServer(serve);
  const agentOptions = https.globalAgent.options;
  const trusted = agentOptions.ca;
  defer(() => {
    agentOptions.ca = trusted;
  });
  defer(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => {
      upstream.close(() => {
        resolve();
      });
    });
  });
  if (upstreamOptions?.tls) {
    agentOptions.ca = readFileSync(certificate);
  }
  await new Promise<void>((resolve) => {
    upstream.listen(0, "127.0.0.1", resolve);
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const socket = path.join(root, "work.sock");
  const instance = state.register("lima:work", socket, "tester");
  state.update(
    "lima:work",
    0,
    { "shields/dotfiles": { read: true, pushCogBranches: true } },
    "tester",
  );
  writeFileSync(
    path.join(
      secretDirectory,
      `${Buffer.from("shields/dotfiles").toString("base64url")}.json`,
    ),
    JSON.stringify({
      client_id: "Iv-test",
      repository: "shields/dotfiles",
      access_token: "ghu_secret",
      access_expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: "ghr_secret",
      refresh_expires_at: Math.floor(Date.now() / 1000) + 86_400,
      web_url: "https://github.com",
      api_url: "https://api.github.com",
    }),
  );
  const origin = `${upstreamOptions?.tls ? "https" : "http"}://127.0.0.1:${String(address.port)}`;
  const poolDirectory = path.join(root, "claude-pool");
  const models = upstreamOptions?.models;
  const poolSpec = models?.pool ?? { alpha: accountToken };
  if (models && typeof poolSpec === "object") {
    writePool(poolDirectory, poolSpec);
  }
  const gateway = new Gateway(state, auth, {
    cert: certificate,
    key,
    adminSocket: path.join(root, "admin.sock"),
    webUpstream: upstreamOptions?.githubOrigins ? "https://github.com" : origin,
    apiUpstream: upstreamOptions?.githubOrigins
      ? "https://api.github.com"
      : origin,
    ...(models && poolSpec !== "unset" ? { pool: poolDirectory } : {}),
    ...(models?.anthropic === undefined
      ? {}
      : { anthropicUpstream: models.anthropic }),
    ...(models?.fireworks === undefined
      ? {}
      : { fireworksUpstream: models.fireworks }),
    ...(models?.fireworksKeyFile === undefined
      ? {}
      : { fireworksKeyFile: models.fireworksKeyFile }),
    ...(models?.codex === undefined ? {} : { codexUpstream: models.codex }),
    ...(models?.codexPool === undefined ? {} : { codexPool: models.codexPool }),
    ...(models?.codexTokenEndpoint === undefined
      ? {}
      : { codexTokenEndpoint: models.codexTokenEndpoint }),
    ...(models?.codexRevokeEndpoint === undefined
      ? {}
      : { codexRevokeEndpoint: models.codexRevokeEndpoint }),
    ...(models?.upstreamIdleTimeout === undefined
      ? {}
      : { upstreamIdleTimeout: models.upstreamIdleTimeout }),
    ...(models?.modelReadTimeout === undefined
      ? {}
      : { modelReadTimeout: models.modelReadTimeout }),
    ...(upstreamOptions?.grace === undefined
      ? {}
      : { proxyGrace: upstreamOptions.grace }),
    ...(upstreamOptions?.deadline === undefined
      ? {}
      : { stopDeadline: upstreamOptions.deadline }),
  });
  const created = spyOn(https, "createServer");
  const earlier = created.mock.results.length;
  defer(() => gateway.stop());
  await gateway.start();
  const result = created.mock.results[earlier];
  assert.equal(result?.type, "return");
  const listener = result.value;
  const responses: Promise<void>[] = [];
  listener.on("request", (_request, response) => {
    responses.push(
      new Promise((resolve) => {
        response.once("close", resolve);
      }),
    );
  });
  const closed = async (): Promise<void> => {
    await Promise.all(responses);
  };
  return {
    root,
    poolDirectory,
    origin,
    socket,
    instance,
    state,
    auth,
    gateway,
    incoming,
    listener,
    created,
    closed,
  };
}

test("the HTTPS socket injects a repo token only after checking the full push and live grant", async () => {
  const { socket, instance, state, incoming, listener } = await startGateway();
  assert.equal(listener.requestTimeout, 3_600_000);
  assert.equal(listener.headersTimeout, 60_000);
  assert.equal(
    (
      await send(
        socket,
        "GET",
        "/__cog__/health",
        Buffer.alloc(0),
        "api.github.com",
      )
    ).status,
    200,
  );
  assert.equal(incoming.length, 0);
  const fetched = await send(
    socket,
    "GET",
    "/shields/dotfiles.git/info/refs?service=git-upload-pack",
  );
  assert.equal(fetched.status, 200);
  assert.equal(
    incoming[0]?.authorization,
    `Basic ${Buffer.from("x-access-token:ghu_secret").toString("base64")}`,
  );
  const good = Buffer.concat([
    packet(
      `${"0".repeat(40)} ${"1".repeat(40)} ${idRef(instance.id)}\0report-status\n`,
    ),
    Buffer.from("0000PACK"),
  ]);
  assert.equal(
    (await send(socket, "POST", "/shields/dotfiles.git/git-receive-pack", good))
      .status,
    200,
  );
  assert.deepEqual(incoming[1]?.body, good);
  const identity = await send(
    socket,
    "GET",
    "/user",
    Buffer.alloc(0),
    "api.github.com",
  );
  assert.equal(identity.status, 200);
  assert.equal(identity.headers.link, pages("repositories/1296269"));
  assert.equal(incoming[2]?.authorization, "Bearer ghu_secret");
  const discovery = Buffer.from(
    JSON.stringify({
      query:
        '{ viewer { login } repo_000: repository(owner: "shields", name: "dotfiles") { name } }',
      variables: null,
    }),
  );
  assert.equal(
    (await send(socket, "POST", "/graphql", discovery, "api.github.com"))
      .status,
    200,
  );
  assert.equal(incoming[3]?.authorization, "Bearer ghu_secret");
  assert.deepEqual(incoming[3].body, discovery);
  const bad = Buffer.concat([
    packet(
      `${"0".repeat(40)} ${"1".repeat(40)} ${idRef(instance.id)}\0report-status\n`,
    ),
    packet(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\n`),
    Buffer.from("0000PACK"),
    Buffer.alloc(4_194_304),
  ]);
  const reported = await send(
    socket,
    "POST",
    "/shields/dotfiles.git/git-receive-pack",
    bad,
  );
  assert.deepEqual(
    { status: reported.status, type: reported.type, body: reported.body },
    {
      status: 200,
      type: "application/x-git-receive-pack-result",
      body: Buffer.concat([
        packet("unpack ok\n"),
        packet(
          `ng ${idRef(instance.id)} another ref update in this push is denied\n`,
        ),
        packet(
          `ng refs/heads/main push destination is outside this VM's cog namespace; allowed namespace: cog/${instance.id}/*\n`,
        ),
        Buffer.from("0000"),
      ]).toString(),
    },
  );
  const unreported = await send(
    socket,
    "POST",
    "/shields/dotfiles.git/git-receive-pack",
    Buffer.concat([
      packet(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\0quiet`),
      Buffer.from("0000PACK"),
    ]),
  );
  assert.equal(unreported.status, 403);
  assert.equal(unreported.type, "text/plain; charset=utf-8");
  assert.equal(
    unreported.body.split("\n", 1)[0],
    `push destination is outside this VM's cog namespace; allowed namespace: cog/${instance.id}/*`,
  );
  assert.match(unreported.body, /^[^\n]+\nrequest ID: [0-9a-f-]{36}\n$/);
  assert.equal(incoming.length, 4);
  for (const log of state.logs(instance.id).slice(0, 2)) {
    assert.equal(log.allowed, false);
    assert.equal(
      log.reason,
      `push destination is outside this VM's cog namespace; allowed namespace: cog/${instance.id}/*`,
    );
    assert.equal(log.outcome, "denied");
  }
  const probe = Buffer.from("0000");
  assert.equal(
    (
      await send(
        socket,
        "POST",
        "/shields/dotfiles.git/git-receive-pack",
        probe,
      )
    ).status,
    200,
  );
  assert.equal(
    incoming[4]?.authorization,
    `Basic ${Buffer.from("x-access-token:ghu_secret").toString("base64")}`,
  );
  assert.deepEqual(incoming[4].body, probe);
  const large = Buffer.concat([good, Buffer.alloc(2 * 1_048_576, 1)]);
  assert.equal(
    (
      await send(socket, "POST", "/shields/dotfiles.git/git-receive-pack", [
        large.subarray(0, 20),
        large.subarray(20),
      ])
    ).status,
    200,
  );
  assert.equal(incoming[5]?.transferEncoding, "chunked");
  assert.equal(incoming[5].authorization, incoming[4].authorization);
  assert.equal(incoming[5].body.length, large.length);
  assert.ok(incoming[5].body.equals(large));
  const shallow = Buffer.concat([packet(`shallow ${"2".repeat(40)}\n`), good]);
  assert.equal(
    (
      await send(socket, "POST", "/shields/dotfiles.git/git-receive-pack", [
        shallow.subarray(0, 20),
        shallow.subarray(20),
      ])
    ).status,
    200,
  );
  assert.equal(incoming[6]?.authorization, incoming[4].authorization);
  assert.deepEqual(incoming[6].body, shallow);
  assert.equal(
    (
      await send(
        socket,
        "POST",
        "/shields/dotfiles.git/git-receive-pack",
        Buffer.from("0000PACK"),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await send(socket, "POST", "/shields/dotfiles.git/git-receive-pack", [
        probe,
        good,
      ])
    ).status,
    403,
  );
  assert.equal(incoming.length, 7);
  const listed = await send(
    socket,
    "GET",
    "/repos/Shields/Dotfiles/pulls",
    Buffer.alloc(0),
    "api.github.com",
  );
  assert.equal(listed.headers.link, pages("repos/shields/dotfiles"));
  const next = /<https:\/\/api\.github\.com([^>]+)>; rel="next"/.exec(
    listed.headers.link,
  )?.[1];
  assert.equal(next, "/repos/shields/dotfiles/pulls?page=2");
  assert.equal(
    (await send(socket, "GET", next, Buffer.alloc(0), "api.github.com")).status,
    200,
  );
  assert.equal(incoming[8]?.target, next);
  assert.equal(incoming[8].authorization, "Bearer ghu_secret");
  state.update("lima:work", 1, {}, "tester");
  assert.equal(
    (await send(socket, "POST", "/graphql", discovery, "api.github.com"))
      .status,
    403,
  );
  assert.equal(
    (
      await send(
        socket,
        "GET",
        "/shields/dotfiles.git/info/refs?service=git-upload-pack",
      )
    ).status,
    200,
  );
  assert.equal(incoming.length, 10);
  assert.equal(incoming[9]?.authorization, undefined);
  const logs = state.logs(instance.id);
  assert.equal(logs.length, 16);
  assert.equal(logs[0]?.revision, 2);
  assert.equal(logs[0].allowed, true);
  assert.equal(logs[0].reason, "anonymous read");

  for (const repository of [
    "shields/dotfiles",
    "octocat/Hello-World",
    "shields/private",
  ]) {
    for (const [host, method, target, body] of [
      [
        "github.com",
        "GET",
        `/${repository}.git/info/refs?service=git-upload-pack`,
        Buffer.alloc(0),
      ],
      [
        "github.com",
        "POST",
        `/${repository}.git/git-upload-pack`,
        Buffer.from("0000"),
      ],
      [
        "github.com",
        "GET",
        `/${repository}/info/refs?service=git-upload-pack`,
        Buffer.alloc(0),
      ],
      [
        "github.com",
        "POST",
        `/${repository}/git-upload-pack`,
        Buffer.from("0000"),
      ],
      ["api.github.com", "GET", `/repos/${repository}/pulls`, Buffer.alloc(0)],
      ["api.github.com", "HEAD", `/repos/${repository}`, Buffer.alloc(0)],
      ["github.com", "GET", `/${repository}`, Buffer.alloc(0)],
      [
        "github.com",
        "HEAD",
        `/${repository}/archive/refs/heads/main.zip`,
        Buffer.alloc(0),
      ],
    ] as const) {
      const response = await send(socket, method, target, body, host);
      assert.equal(
        response.status,
        repository === "shields/private" ? 404 : 200,
        target,
      );
      assert.equal(incoming.at(-1)?.authorization, undefined, target);
      assert.equal(incoming.at(-1)?.cookie, undefined, target);
      assert.deepEqual(incoming.at(-1)?.body, body, target);
      assert.equal(
        response.headers.link,
        pages(
          host === "api.github.com"
            ? `repos/${repository.toLowerCase()}`
            : "repositories/1296269",
        ),
        target,
      );
    }
  }
  const forwarded = incoming.length;
  for (const [host, method, target, body] of [
    [
      "github.com",
      "GET",
      "/shields/dotfiles.git/info/refs?service=git-receive-pack",
      Buffer.alloc(0),
    ],
    ["github.com", "POST", "/shields/dotfiles.git/git-receive-pack", good],
    ["github.com", "POST", "/shields/dotfiles.git/git-receive-pack", probe],
    [
      "api.github.com",
      "POST",
      "/repos/shields/dotfiles/issues",
      Buffer.from("{}"),
    ],
    ["api.github.com", "POST", "/graphql", discovery],
    ["api.github.com", "GET", "/user", Buffer.alloc(0)],
  ] as const) {
    const denied = await send(socket, method, target, body, host);
    assert.equal(denied.status, 403, target);
    if (host === "github.com") {
      assert.equal(denied.type, "text/plain; charset=utf-8", target);
      assert.match(denied.body, /^repository is not granted to this VM\n/);
    } else {
      assert.equal(denied.type, "application/json", target);
      assert.equal(
        (JSON.parse(denied.body) as { message: unknown }).message,
        target === "/repos/shields/dotfiles/issues"
          ? "unsupported GitHub API operation"
          : "repository is not granted to this VM",
        target,
      );
    }
  }
  state.disable("lima:work", "tester");
  assert.equal((await send(socket, "GET", "/shields/dotfiles")).status, 403);
  assert.equal(incoming.length, forwarded);
});

test("the gateway inspects a body whenever the policy would route the request, however the target is spelled", async () => {
  const { socket, instance, incoming } = await startGateway();
  const repository = "/shields/dotfiles.git";
  const pushBody = (ref: string, capabilities: string): Buffer =>
    Buffer.concat([
      packet(`${"0".repeat(40)} ${"1".repeat(40)} ${ref}\0${capabilities}\n`),
      Buffer.from("0000PACK"),
    ]);
  const queryBody = (name: string): Buffer =>
    Buffer.from(
      JSON.stringify({
        query: `{ repo_000: repository(owner: "shields", name: "${name}") { name } }`,
        variables: null,
      }),
    );
  const good = pushBody(idRef(instance.id), "report-status");
  const bad = pushBody("refs/heads/main", "quiet");
  const goodQuery = queryBody("dotfiles");
  const badQuery = queryBody("other");
  for (const [host, target, allowedBody, deniedBody] of [
    ["github.com", `${repository}/git-receive-pack?`, good, bad],
    ["github.com", `${repository}/git-receive-pack#x`, good, bad],
    ["github.com", "/shields/dotfiles.git\\git-receive-pack", good, bad],
    ["api.github.com", "/graphql?", goodQuery, badQuery],
    ["api.github.com", "/graphql#x", goodQuery, badQuery],
    ["api.github.com", "/x/../graphql", goodQuery, badQuery],
    ["api.github.com", "/%2e/graphql", goodQuery, badQuery],
  ] as const) {
    const before = incoming.length;
    const refused = await send(socket, "POST", target, deniedBody, host);
    assert.equal(refused.status, 403, target);
    assert.equal(incoming.length, before, target);
    const accepted = await send(socket, "POST", target, allowedBody, host);
    assert.equal(accepted.status, 200, target);
    assert.equal(incoming.length, before + 1, target);
    assert.equal(
      incoming[before]?.target,
      host === "github.com" ? `${repository}/git-receive-pack` : "/graphql",
      target,
    );
    assert.deepEqual(incoming[before].body, allowedBody, target);
  }
});

test("a POST with a query string that the policy refuses is denied without its body being read", async () => {
  const { socket, instance, incoming, state } = await startGateway();
  for (const [host, target, body, headers, reason] of [
    [
      "github.com",
      "/shields/dotfiles.git/git-receive-pack?x=1",
      Buffer.concat([
        packet(
          `${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\0report-status\n`,
        ),
        Buffer.from("0000PACK"),
      ]),
      {},
      "unsupported GitHub Git operation",
    ],
    [
      "api.github.com",
      "/graphql?x=1",
      Buffer.from("{}"),
      { "content-encoding": "gzip" },
      "unsupported GitHub API operation",
    ],
  ] as const) {
    const refused = await send(socket, "POST", target, body, host, headers);
    assert.equal(refused.status, 403, target);
    assert.equal(state.logs(instance.id)[0]?.reason, reason, target);
  }
  assert.equal(incoming.length, 0);
});

test("a pull request from the VM's own branch reaches GitHub as the body the gateway built, and no other does", async () => {
  const seen: unknown[] = [];
  const { socket, instance, state } = await startGateway({
    handler: (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
      });
      request.on("end", () => {
        seen.push({
          method: request.method,
          target: request.url,
          authorization: request.headers.authorization,
          type: request.headers["content-type"],
          length: request.headers["content-length"],
          transferEncoding: request.headers["transfer-encoding"],
          body: Buffer.concat(chunks).toString(),
        });
        response
          .writeHead(201, { "content-type": "application/json" })
          .end('{"number":7}');
      });
    },
  });
  const head = `cog/${instance.id}/one`;
  const target = "/repos/shields/dotfiles/pulls";
  const opened = await send(
    socket,
    "POST",
    target,
    Buffer.from(
      `{"head":"main","draft":true,"title":"T","base":"main","head":"${head}"}`,
    ),
    "api.github.com",
    { "content-type": "application/json; charset=utf-7" },
  );
  assert.equal(opened.status, 201);
  assert.equal(opened.body, '{"number":7}');
  const shorter = JSON.stringify({
    title: "T",
    head,
    base: "main",
    draft: true,
  });
  assert.deepEqual(seen, [
    {
      method: "POST",
      target,
      authorization: "Bearer ghu_secret",
      type: "application/json",
      length: String(shorter.length),
      transferEncoding: undefined,
      body: shorter,
    },
  ]);
  const [row] = state.logs(instance.id);
  assert.equal(row?.repository, "shields/dotfiles");
  assert.equal(row.operation, "pull.create");
  assert.deepEqual(row.refs, [`refs/heads/${head}`]);
  assert.equal(row.allowed, true);
  assert.equal(row.upstreamStatus, 201);

  const good = { title: "T", head, base: "main" };
  // Each byte that is not UTF-8 is sent as U+FFFD, which is three, and a
  // chunked body has no length of its own.
  const invalid = Buffer.concat([
    Buffer.from(`{"base":"main","head":"${head}","title":"`),
    Buffer.alloc(10, 0xff),
    Buffer.from('"}'),
  ]);
  const longer = JSON.stringify({ ...good, title: "\u{FFFD}".repeat(10) });
  for (const body of [
    invalid,
    [invalid.subarray(0, 20), invalid.subarray(20)],
  ]) {
    seen.length = 0;
    assert.equal(
      (await send(socket, "POST", target, body, "api.github.com")).status,
      201,
    );
    assert.equal(
      (
        await send(
          socket,
          "GET",
          "/repos/shields/dotfiles",
          [],
          "api.github.com",
        )
      ).status,
      201,
    );
    assert.deepEqual(
      seen.map((request) => {
        const {
          method,
          length,
          transferEncoding,
          body: sent,
        } = request as {
          method: string;
          length: string | undefined;
          transferEncoding: string | undefined;
          body: string;
        };
        return { method, length, transferEncoding, sent };
      }),
      [
        {
          method: "POST",
          length: String(Buffer.byteLength(longer)),
          transferEncoding: undefined,
          sent: longer,
        },
        {
          method: "GET",
          length: undefined,
          transferEncoding: undefined,
          sent: "",
        },
      ],
    );
  }
  seen.length = 1;
  for (const [method, path, body, headers, reason] of [
    [
      "POST",
      target,
      { ...good, head: "main" },
      {},
      `pull request head is outside this VM's cog namespace; allowed namespace: cog/${instance.id}/*`,
    ],
    [
      "POST",
      target,
      { ...good, issue: 1 },
      {},
      "a pull request may set only title, head, base, body and draft",
    ],
    [
      "POST",
      target,
      { ...good, base: `cog/${instance.id}/two` },
      {},
      "pull request base must be a branch outside the cog namespace",
    ],
    [
      "POST",
      target,
      good,
      { "content-encoding": "gzip" },
      "encoded request bodies are unsupported",
    ],
    [
      "POST",
      "/repos/shields/other/pulls",
      good,
      {},
      "repository is not granted to this VM",
    ],
    ["PUT", `${target}/1/merge`, {}, {}, "unsupported GitHub API operation"],
    ["PATCH", `${target}/1`, {}, {}, "unsupported GitHub API operation"],
    [
      "POST",
      `${target}/1/comments`,
      good,
      {},
      "unsupported GitHub API operation",
    ],
  ] as const) {
    const refused = await send(
      socket,
      method,
      path,
      Buffer.from(JSON.stringify(body)),
      "api.github.com",
      headers,
    );
    assert.equal(refused.status, 403, reason);
    assert.equal(state.logs(instance.id)[0]?.reason, reason);
  }
  const large = await send(
    socket,
    "POST",
    target,
    Buffer.from(JSON.stringify({ ...good, body: "x".repeat(1_048_576) })),
    "api.github.com",
  );
  assert.equal(large.status, 403);
  assert.equal(
    state.logs(instance.id)[0]?.reason,
    "request prefix is too large",
  );

  state.update(
    "lima:work",
    1,
    { "shields/dotfiles": { read: true, pushCogBranches: false } },
    "tester",
  );
  const readOnly = await send(
    socket,
    "POST",
    target,
    Buffer.from(JSON.stringify(good)),
    "api.github.com",
  );
  assert.equal(readOnly.status, 403);
  assert.equal(
    state.logs(instance.id)[0]?.reason,
    "pull requests are not granted for this repository",
  );
  assert.equal(seen.length, 1);
});

test("a GraphQL body past the inspection limit is denied while it is being read", async () => {
  const { socket, instance, incoming, state } = await startGateway();
  const refused = await send(
    socket,
    "POST",
    "/graphql",
    Buffer.alloc(1_048_577),
    "api.github.com",
  );
  assert.equal(refused.status, 403);
  assert.equal(
    state.logs(instance.id)[0]?.reason,
    "request prefix is too large",
  );
  assert.equal(incoming.length, 0);
});

test("a push to a cog branch name that Git would refuse is denied before anything reaches the upstream", async () => {
  const { socket, instance, incoming, state } = await startGateway();
  const reply = await send(
    socket,
    "POST",
    "/shields/dotfiles.git/git-receive-pack",
    Buffer.concat([
      packet(
        `${"0".repeat(40)} ${"1".repeat(40)} refs/heads/cog/${instance.id}/../../main\0report-status\n`,
      ),
      Buffer.from("0000PACK"),
    ]),
  );
  assert.equal(reply.status, 403);
  assert.match(reply.body, /push destination is not a valid Git ref name/);
  assert.equal(incoming.length, 0);
  assert.equal(state.logs(instance.id)[0]?.allowed, false);
  assert.equal(
    state.logs(instance.id)[0]?.reason,
    "push destination is not a valid Git ref name",
  );
});

test("Content-Encoding reaches GitHub only on fetch bodies, and inspected bodies must be unencoded", async () => {
  const { socket, instance, incoming } = await startGateway();
  const negotiation = gzipSync(
    Buffer.concat([packet(`want ${"1".repeat(40)}\n`), Buffer.from("0000")]),
  );
  assert.equal(
    (
      await send(
        socket,
        "POST",
        "/shields/dotfiles.git/git-upload-pack",
        negotiation,
        "github.com",
        { "content-encoding": "gzip" },
      )
    ).status,
    200,
  );
  assert.equal(incoming.at(-1)?.contentEncoding, "gzip");
  assert.deepEqual(incoming.at(-1)?.body, negotiation);
  assert.equal(
    (
      await send(
        socket,
        "GET",
        "/shields/dotfiles.git/info/refs?service=git-upload-pack",
        Buffer.alloc(0),
        "github.com",
        { "content-encoding": "gzip" },
      )
    ).status,
    200,
  );
  assert.equal(incoming.at(-1)?.contentEncoding, undefined);

  const push = Buffer.concat([
    packet(
      `${"0".repeat(40)} ${"1".repeat(40)} ${idRef(instance.id)}\0report-status\n`,
    ),
    Buffer.from("0000PACK"),
  ]);
  const query = Buffer.from(
    JSON.stringify({
      query: '{ repository(owner: "shields", name: "dotfiles") { name } }',
    }),
  );
  const forwarded = incoming.length;
  for (const [host, target, body, encoding] of [
    ["github.com", "/shields/dotfiles.git/git-receive-pack", push, "gzip"],
    [
      "github.com",
      "/shields/dotfiles.git/git-receive-pack",
      gzipSync(push),
      "gzip",
    ],
    ["github.com", "/shields/dotfiles.git/git-receive-pack", push, ""],
    ["api.github.com", "/graphql", query, "br"],
    ["api.github.com", "/graphql", query, "identity, gzip"],
  ] as const) {
    const response = await send(socket, "POST", target, body, host, {
      "content-encoding": encoding,
    });
    assert.equal(response.status, 403, `${target} ${encoding}`);
    assert.match(
      response.body,
      host === "github.com"
        ? /^encoded request bodies are unsupported\n/
        : /"message":"encoded request bodies are unsupported"/,
    );
  }
  assert.equal(incoming.length, forwarded);

  for (const [host, target, body, encoding] of [
    ["github.com", "/shields/dotfiles.git/git-receive-pack", push, "identity"],
    ["api.github.com", "/graphql", query, "Identity"],
  ] as const) {
    assert.equal(
      (
        await send(socket, "POST", target, body, host, {
          "content-encoding": encoding,
        })
      ).status,
      200,
      target,
    );
    assert.equal(incoming.at(-1)?.contentEncoding, undefined, target);
    assert.deepEqual(incoming.at(-1)?.body, body, target);
  }
});

async function exchange(
  socket: string,
  host: string,
  request: string,
): Promise<string> {
  const client = tlsConnect({
    path: socket,
    servername: host,
    rejectUnauthorized: false,
  });
  defer(() => {
    client.destroy();
  });
  const chunks: Buffer[] = [];
  client.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  client.write(request);
  await within("the gateway to close the connection", once(client, "close"));
  return Buffer.concat(chunks).toString();
}

function smugglingUpstream(): {
  received: Buffer[];
  connection: (socket: Socket) => void;
} {
  const received: Buffer[] = [];
  return {
    received,
    connection: (socket) => {
      let replied = false;
      socket.on("data", (chunk: Buffer) => {
        received.push(chunk);
        if (replied || !Buffer.concat(received).includes("\r\n\r\n")) {
          return;
        }
        replied = true;
        socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
      });
    },
  };
}

function rawRequest(
  method: string,
  target: string,
  host: string,
  headers = "",
  payload = "",
): string {
  const lines = [`host: ${host}`, "connection: close", headers].filter(Boolean);
  return `${method} ${target} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n${payload}`;
}

const hiddenRequest = "GET /user HTTP/1.1\r\nhost: api.github.com\r\n\r\n";
const chunkedBody = `${hiddenRequest.length.toString(16)}\r\n${hiddenRequest}\r\n0\r\n\r\n`;

test("a GET or HEAD with a chunked body is denied and none of it reaches the upstream", async () => {
  const { received, connection } = smugglingUpstream();
  const { socket, instance, state } = await startGateway({ connection });
  const requests = [
    ["api.github.com", "GET", "/repos/shields/dotfiles/pulls"],
    ["api.github.com", "HEAD", "/repos/shields/dotfiles"],
    [
      "github.com",
      "GET",
      "/shields/dotfiles.git/info/refs?service=git-upload-pack",
    ],
  ] as const;
  for (const [host, method, target] of requests) {
    const reply = await exchange(
      socket,
      host,
      rawRequest(
        method,
        target,
        host,
        "transfer-encoding: chunked",
        chunkedBody,
      ),
    );
    assert.equal(Buffer.concat(received).toString(), "", `${method} ${target}`);
    assert.match(reply, /^HTTP\/1\.1 403 /, `${method} ${target}`);
  }
  assert.deepEqual(
    state
      .logs(instance.id)
      .map(({ allowed, reason, outcome }) => ({ allowed, reason, outcome })),
    requests.map(() => ({
      allowed: false,
      reason: "GET and HEAD requests must not have a body",
      outcome: "denied",
    })),
  );
  assert.deepEqual(
    state
      .logs(instance.id)
      .map(({ operation, repository }) => `${operation} ${String(repository)}`)
      .toSorted((a, b) => a.localeCompare(b)),
    [
      "api.read shields/dotfiles",
      "api.read shields/dotfiles",
      "git.read shields/dotfiles",
    ],
  );
});

test("ambiguous request framing never reaches the upstream, and a GET with an empty body does", async () => {
  const { received, connection } = smugglingUpstream();
  const { socket, instance, state } = await startGateway({ connection });
  const outcomes: [string, string, string, number][] = [
    // The HTTP parser or the gateway rejects these; either way nothing
    // reaches the upstream.
    [
      "GET",
      "transfer-encoding: chunked\r\ncontent-length: 5",
      chunkedBody,
      400,
    ],
    [
      "GET",
      "content-length: 5\r\ntransfer-encoding: chunked",
      chunkedBody,
      400,
    ],
    [
      "POST",
      "transfer-encoding: chunked\r\ncontent-length: 5",
      chunkedBody,
      400,
    ],
    ["GET", "transfer-encoding: chunked, identity", chunkedBody, 400],
    [
      "GET",
      "transfer-encoding: chunked\r\ntransfer-encoding: chunked",
      chunkedBody,
      400,
    ],
    ["GET", "transfer-encoding : chunked", chunkedBody, 400],
    ["GET", "transfer-encoding: chunked\r\n\tfolded", chunkedBody, 400],
    ["GET", "content-length: 5\r\ncontent-length: 6", "abcde", 400],
    ["GET", "content-length: +5", "abcde", 400],
    ["GET", "content-length: 5", "abcde", 403],
    ["GET", "content-length: 1", "a", 403],
    ["GET", "transfer-encoding: gzip, chunked", chunkedBody, 403],
    ["GET", "transfer-encoding: gzip", chunkedBody, 403],
    ["GET", "transfer-encoding: identity", "", 403],
    ["GET", "transfer-encoding:", "", 403],
    ["GET", "transfer-encoding:\tchunked", chunkedBody, 403],
    ["GET", "content-length: 0", "", 200],
  ];
  for (const [method, headers, payload, status] of outcomes) {
    received.length = 0;
    const reply = await exchange(
      socket,
      "api.github.com",
      rawRequest(
        method,
        "/repos/shields/dotfiles/pulls",
        "api.github.com",
        headers,
        payload,
      ),
    );
    const label = `${method} ${JSON.stringify(headers)}`;
    const replied = Number(reply.split(" ", 2)[1]);
    assert.ok(
      status === 400 ? replied === 400 || replied === 403 : replied === status,
      `${label}: ${String(replied)}`,
    );
    const request = Buffer.concat(received).toString();
    if (status === 200) {
      assert.equal(request.split("\r\n\r\n").at(-1), "", label);
      assert.doesNotMatch(request, /GET \/user/, label);
    } else {
      assert.equal(request, "", label);
    }
  }
  const denied = state.logs(instance.id).filter(({ allowed }) => !allowed);
  const must = outcomes.filter((outcome) => outcome[3] === 403).length;
  const may = outcomes.filter((outcome) => outcome[3] === 400).length;
  assert.ok(
    denied.length >= must && denied.length <= must + may,
    `${String(denied.length)} denials`,
  );
});

test("a request target that names an authority is denied and sends no credentials upstream", async () => {
  const { socket, instance, state, incoming, origin } = await startGateway({
    githubOrigins: true,
  });
  const local = new URL(origin);
  const reached: string[] = [];
  const redirect = (url: URL, options: https.RequestOptions): ClientRequest => {
    reached.push(url.href);
    const redirected = new URL(url);
    redirected.protocol = local.protocol;
    redirected.host = local.host;
    return httpRequest(redirected, options);
  };
  spyOn(https, "request").mockImplementation(redirect as typeof https.request);
  const targets = [
    [
      "github.com",
      "//attacker:ghp_token@github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack",
    ],
    [
      "github.com",
      "//attacker:ghp_token@github.com/shields/dotfiles.git/info/refs?service=git-upload-pack",
    ],
    [
      "api.github.com",
      "//attacker:ghp_token@api.github.com/repos/octocat/Hello-World/pulls",
    ],
    ["github.com", "//github.com/octocat/Hello-World"],
    [
      "github.com",
      String.raw`/\attacker:ghp_token@github.com/octocat/Hello-World`,
    ],
  ] as const;
  for (const [host, target] of targets) {
    const reply = await exchange(
      socket,
      host,
      rawRequest("GET", target, host, "accept: */*", ""),
    );
    assert.equal(Number(reply.split(" ", 2)[1]), 403, `${host} ${target}`);
  }
  assert.equal(reached.length, 0);
  assert.equal(incoming.length, 0);
  const logs = state.logs(instance.id);
  assert.equal(logs.length, targets.length);
  for (const log of logs) {
    assert.equal(log.allowed, false);
    assert.equal(log.reason, "request target must stay on its GitHub host");
    assert.equal(log.outcome, "denied");
  }
  const control = await exchange(
    socket,
    "github.com",
    rawRequest(
      "GET",
      "/octocat/Hello-World.git/info/refs?service=git-upload-pack",
      "github.com",
      "accept: */*",
      "",
    ),
  );
  assert.equal(Number(control.split(" ", 2)[1]), 200);
  assert.deepEqual(reached, [
    "https://github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack",
  ]);
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0]?.authorization, undefined);
});

test("a state failure as a request starts is a 503 with an audit row and does not crash the gateway", async () => {
  const { socket, instance, state } = await startGateway();
  const stderr = captureStderr();
  spyOn(state, "byId").mockImplementationOnce((): never => {
    throw new Error("database is locked");
  });
  const { response } = open(socket);
  const reply = await within("the gateway to answer", response);
  assert.equal(reply.status, 503);
  await nextTurn();
  const requestId = requestIdIn(reply.body);
  assert.deepEqual(
    state.logs(instance.id).map(({ id, allowed, reason, outcome }) => ({
      id,
      allowed,
      reason,
      outcome,
    })),
    [
      {
        id: requestId,
        allowed: false,
        reason: "gateway request failed",
        outcome: "denied",
      },
    ],
  );
  assert.deepEqual(stderr, [
    failureLine(requestId, instance, "Error: database is locked"),
  ]);
});

test("a failure that is not a policy denial is reported on stderr, audited and answered with a 503", async () => {
  const { socket, instance, state, auth } = await startGateway();
  const stderr = captureStderr();
  const denied = await send(
    socket,
    "POST",
    "/graphql?x=1",
    Buffer.from("{}"),
    "api.github.com",
  );
  assert.equal(denied.status, 403);
  assert.deepEqual(stderr, []);
  spyOn(auth, "token").mockRejectedValueOnce(
    new Error("GitHub refused refresh for shields/dotfiles"),
  );
  const failed = await send(
    socket,
    "GET",
    "/shields/dotfiles.git/info/refs?service=git-upload-pack",
  );
  assert.equal(failed.status, 503);
  assert.match(failed.body, /gateway request failed/);
  assert.deepEqual(stderr, [
    failureLine(
      requestIdIn(failed.body),
      instance,
      "Error: GitHub refused refresh for shields/dotfiles",
    ),
  ]);
  assert.deepEqual(
    state
      .logs(instance.id)
      .map(({ reason, outcome }) => ({ reason, outcome }))
      .toSorted((a, b) => a.reason.localeCompare(b.reason)),
    [
      { reason: "gateway request failed", outcome: "denied" },
      { reason: "unsupported GitHub API operation", outcome: "denied" },
    ],
  );
});

test("an upstream that failed on every address is reported with each of its failures", async () => {
  const { socket, instance, auth } = await startGateway();
  const stderr = captureStderr();
  spyOn(auth, "token").mockRejectedValueOnce(
    new AggregateError(
      [
        new Error("connect ECONNREFUSED ::1:443"),
        new Error("connect ECONNREFUSED 127.0.0.1:443"),
      ],
      "all attempts failed",
    ),
  );
  const failed = await send(
    socket,
    "GET",
    "/shields/dotfiles.git/info/refs?service=git-upload-pack",
  );
  assert.equal(failed.status, 503);
  assert.deepEqual(stderr, [
    failureLine(
      requestIdIn(failed.body),
      instance,
      "AggregateError: all attempts failed: Error: connect ECONNREFUSED ::1:443; Error: connect ECONNREFUSED 127.0.0.1:443",
    ),
  ]);
});

test("a state failure that also stops the audit write is reported on stderr and answered with a 503", async () => {
  const { socket, instance, state } = await startGateway();
  const stderr = captureStderr();
  const failure = (): never => {
    throw new Error("database is locked");
  };
  spyOn(state, "byId").mockImplementation(failure);
  spyOn(state, "logDecision").mockImplementation(failure);
  const { response } = open(socket);
  const reply = await within("the gateway to answer", response);
  await nextTurn();
  assert.equal(reply.status, 503);
  assert.match(reply.body, /gateway audit unavailable/);
  assert.deepEqual(stderr, [
    failureLine(requestIdIn(reply.body), instance, "Error: database is locked"),
    "cog audit failure: Error: database is locked\n",
  ]);
});

test("the health path is answered locally however the target spells it", async () => {
  const { socket, state, incoming } = await startGateway();
  const audit = recordFinishes(state, 3);
  for (const target of [
    "/__cog__/health",
    "/x/../__cog__/health",
    "/__cog__/./health",
  ]) {
    const response = await send(
      socket,
      "GET",
      target,
      Buffer.alloc(0),
      "api.github.com",
    );
    assert.equal(response.status, 200, target);
    assert.equal(response.body, "cog ready\n", target);
  }
  await within("the audit rows", audit.all);
  assert.deepEqual(
    audit.calls,
    Array.from({ length: 3 }, () => ({ status: 200, outcome: "completed" })),
  );
  assert.equal(incoming.length, 0);
  const page = await send(socket, "GET", "/shields/dotfiles");
  assert.equal(page.body, "ok");
  assert.equal(incoming.length, 1);
});

function signal(): { promise: Promise<undefined>; resolve: () => void } {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return {
    promise,
    resolve: () => {
      resolve(undefined);
    },
  };
}

async function within<T>(what: string, pending: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what} did not happen within 5 s`));
    }, 5000);
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const requestShapes: Record<
  "get" | "post" | "upload" | "push" | "deniedPush",
  { method: string; path: string; body?: string; ends: boolean }
> = {
  get: {
    method: "GET",
    path: "/shields/dotfiles.git/info/refs?service=git-upload-pack",
    ends: true,
  },
  post: {
    method: "POST",
    path: "/shields/dotfiles.git/git-upload-pack",
    body: "0000",
    ends: true,
  },
  upload: {
    method: "POST",
    path: "/shields/dotfiles.git/git-upload-pack",
    body: "0000",
    ends: false,
  },
  push: {
    method: "POST",
    path: "/shields/dotfiles.git/git-receive-pack",
    body: "00",
    ends: false,
  },
  deniedPush: {
    method: "POST",
    path: "/shields/dotfiles.git/git-receive-pack",
    body: `${packet(`${"0".repeat(40)} ${"1".repeat(40)} refs/heads/main\0report-status\n`).toString()}0000`,
    ends: false,
  },
};

function open(
  socket: string,
  mode: keyof typeof requestShapes = "get",
  agent: https.Agent | false = false,
): {
  request: ClientRequest;
  firstData: Promise<void>;
  response: Promise<{ status: number; body: string; complete: boolean }>;
} {
  const { method, path, body, ends } = requestShapes[mode];
  const request = https.request({
    socketPath: socket,
    servername: "github.com",
    rejectUnauthorized: false,
    method,
    path,
    agent,
    headers: { host: "github.com" },
  });
  defer(() => {
    request.destroy();
  });
  const firstData = signal();
  const response = new Promise<{
    status: number;
    body: string;
    complete: boolean;
  }>((resolve, reject) => {
    request.once("error", reject);
    request.once("response", (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        firstData.resolve();
      });
      incoming.once("close", () => {
        resolve({
          status: incoming.statusCode ?? 0,
          body: Buffer.concat(chunks).toString(),
          complete: incoming.complete,
        });
      });
    });
  });
  if (ends) {
    request.end(body);
  } else {
    request.write(body ?? "");
  }
  return { request, firstData: firstData.promise, response };
}

function recordFinishes(
  state: State,
  expected = 1,
): {
  calls: { status: number | null; outcome: string }[];
  first: Promise<void>;
  all: Promise<void>;
} {
  const calls: { status: number | null; outcome: string }[] = [];
  const first = signal();
  const all = signal();
  const finish = state.finish.bind(state);
  spyOn(state, "finish").mockImplementation(
    (
      id: string,
      status: number | null,
      durationMs: number,
      outcome: string,
    ): void => {
      finish(id, status, durationMs, outcome);
      calls.push({ status, outcome });
      first.resolve();
      if (calls.length === expected) {
        all.resolve();
      }
    },
  );
  return { calls, first: first.promise, all: all.promise };
}

function captureStderr(): string[] {
  const writes: string[] = [];
  spyOn(process.stderr, "write").mockImplementation((chunk) => {
    writes.push(String(chunk));
    return true;
  });
  return writes;
}

function requestIdIn(body: string): string {
  const id = /^request ID: ([0-9a-f-]{36})$/m.exec(body)?.[1];
  assert.ok(id, body);
  return id;
}

function failureLine(
  requestId: string,
  instance: Instance,
  cause: string,
): string {
  return `cog: gateway request failed (request ${requestId}, VM ${instance.id}): ${cause}\n`;
}

function failureLinePattern(
  state: State,
  instance: Instance,
  cause: string,
): RegExp {
  const [row, ...others] = state.logs(instance.id);
  assert.ok(row);
  assert.deepEqual(others, []);
  return new RegExp(
    String.raw`^cog: gateway request failed \(request ${row.id}, VM ${instance.id}\): ${cause}\n$`,
  );
}

function auditRows(
  state: State,
  instance: Instance,
): { outcome: string; upstreamStatus: number | null }[] {
  return state
    .logs(instance.id)
    .map(({ outcome, upstreamStatus }) => ({ outcome, upstreamStatus }));
}

const endings = {
  fin: (socket: Socket) => {
    socket.end();
  },
  destroy: (socket: Socket) => {
    socket.destroy();
  },
  reset: (socket: Socket) => {
    socket.resetAndDestroy();
  },
};

const endsEarly: {
  name: string;
  tls: boolean;
  begin: RequestListener;
  end: keyof typeof endings;
}[] = [
  {
    name: "FIN after a chunk, without the final chunk",
    tls: false,
    begin: (_request, response) => {
      response.writeHead(200);
      response.write("partial");
    },
    end: "fin",
  },
  {
    name: "FIN in the middle of a chunk",
    tls: false,
    begin: (request, response) => {
      response.writeHead(200, { "transfer-encoding": "chunked" });
      response.flushHeaders();
      request.socket.write("64\r\npart");
    },
    end: "fin",
  },
  {
    name: "FIN before the end of a Content-Length body",
    tls: false,
    begin: (_request, response) => {
      response.writeHead(200, { "content-length": 100_000 });
      response.write("partial");
    },
    end: "fin",
  },
  {
    name: "TLS close_notify without the final chunk",
    tls: true,
    begin: (_request, response) => {
      response.writeHead(200);
      response.write("partial");
    },
    end: "fin",
  },
  {
    name: "TLS EOF without close_notify",
    tls: true,
    begin: (_request, response) => {
      response.writeHead(200);
      response.write("partial");
    },
    end: "destroy",
  },
  {
    name: "TCP reset",
    tls: false,
    begin: (_request, response) => {
      response.writeHead(200, { "content-length": 100_000 });
      response.write("partial");
    },
    end: "reset",
  },
];

for (const { name, tls, begin, end } of endsEarly) {
  test(`an upstream that ends its body early (${name}) fails the client's response and is audited as a gateway error`, async () => {
    const clientHasData = signal();
    const { socket, instance, state, closed } = await startGateway({
      handler: (request, response) => {
        begin(request, response);
        void clientHasData.promise.then(() => {
          endings[end](request.socket);
        });
      },
      tls,
    });
    const stderr = captureStderr();
    const audit = recordFinishes(state);
    const { firstData, response } = open(socket);
    void firstData.then(clientHasData.resolve);
    const fetched = await within("the client's response to close", response);
    await within("the audit row", audit.first);
    await within("the gateway's response to close", closed());
    assert.equal(fetched.status, 200);
    assert.equal(fetched.complete, false);
    assert.deepEqual(auditRows(state, instance), [
      { outcome: "gateway-error", upstreamStatus: null },
    ]);
    assert.deepEqual(audit.calls, [{ status: null, outcome: "gateway-error" }]);
    assert.match(stderr.join(""), failureLinePattern(state, instance, ".+"));
  });
}

for (const { name, respond } of [
  {
    name: "Content-Length body",
    respond: ((_request, response) => {
      response.writeHead(200, { "content-length": 7 }).end("partial");
    }) satisfies RequestListener,
  },
  {
    name: "chunked body",
    respond: ((_request, response) => {
      response.writeHead(200);
      response.write("par");
      response.end("tial");
    }) satisfies RequestListener,
  },
  {
    name: "body that ends when the upstream closes the connection",
    respond: ((request) => {
      request.socket.end("HTTP/1.1 200 OK\r\nconnection: close\r\n\r\npartial");
    }) satisfies RequestListener,
  },
]) {
  test(`a complete response (${name}) is audited once, as completed`, async () => {
    const { socket, instance, state, closed } = await startGateway({
      handler: respond,
      tls: false,
    });
    const audit = recordFinishes(state);
    const { response } = open(socket);
    const fetched = await within("the client's response to close", response);
    await within("the audit row", audit.first);
    await within("the gateway's response to close", closed());
    assert.deepEqual(fetched, { status: 200, body: "partial", complete: true });
    assert.deepEqual(auditRows(state, instance), [
      { outcome: "completed", upstreamStatus: 200 },
    ]);
    assert.deepEqual(audit.calls, [{ status: 200, outcome: "completed" }]);
  });
}

for (const [name, respond] of [
  [
    "hangs up",
    (request) => {
      request.socket.destroy();
    },
  ],
  [
    "resets the connection",
    (request) => {
      request.socket.resetAndDestroy();
    },
  ],
] as [string, RequestListener][]) {
  test(`an upstream that ${name} before sending headers is a gateway error with a 503`, async () => {
    const { socket, instance, state, closed } = await startGateway({
      handler: respond,
      tls: false,
    });
    const stderr = captureStderr();
    const audit = recordFinishes(state);
    const { response } = open(socket);
    const fetched = await within("the client's response to close", response);
    await within("the audit row", audit.first);
    await within("the gateway's response to close", closed());
    assert.equal(fetched.status, 503);
    assert.equal(fetched.complete, true);
    assert.deepEqual(auditRows(state, instance), [
      { outcome: "gateway-error", upstreamStatus: null },
    ]);
    assert.deepEqual(audit.calls, [{ status: null, outcome: "gateway-error" }]);
    assert.match(stderr.join(""), failureLinePattern(state, instance, ".+"));
  });
}

test("an upstream status that cannot be relayed is a gateway error with a 503 and a closed upstream connection, and the gateway keeps serving", async () => {
  let answers = 0;
  const upstreamClosed = signal();
  const { socket, instance, state, closed } = await startGateway({
    handler: (request, response) => {
      answers += 1;
      if (answers === 1) {
        request.socket.once("close", upstreamClosed.resolve);
        request.socket.write(
          "HTTP/1.1 099 Weird\r\ncontent-length: 100000\r\n\r\npartial",
        );
      } else {
        response.writeHead(200, { "content-length": 2 }).end("ok");
      }
    },
    tls: false,
  });
  const stderr = captureStderr();
  const audit = recordFinishes(state);
  const target = "/shields/dotfiles.git/info/refs?service=git-upload-pack";
  const broken = await within("the response", send(socket, "GET", target));
  await within("the audit row", audit.first);
  await within("the upstream connection to close", upstreamClosed.promise);
  assert.equal(broken.status, 503);
  assert.deepEqual(audit.calls, [{ status: null, outcome: "gateway-error" }]);
  assert.match(stderr.join(""), failureLinePattern(state, instance, ".+"));
  const next = await within("the response", send(socket, "GET", target));
  await within("the gateway's responses to close", closed());
  assert.equal(next.status, 200);
  assert.equal(next.body, "ok");
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "completed", upstreamStatus: 200 },
    { outcome: "gateway-error", upstreamStatus: null },
  ]);
});

test("a Content-Length response that names a Trailer header is delivered without it", async () => {
  const { socket, instance, state, closed } = await startGateway({
    handler: (request) => {
      request.socket.end(
        "HTTP/1.1 200 OK\r\ncontent-length: 2\r\ntrailer: x-checksum\r\nconnection: close\r\n\r\nok",
      );
    },
    tls: false,
  });
  const audit = recordFinishes(state);
  const fetched = await within(
    "the response",
    send(
      socket,
      "GET",
      "/shields/dotfiles.git/info/refs?service=git-upload-pack",
    ),
  );
  await within("the audit row", audit.first);
  await within("the gateway's response to close", closed());
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body, "ok");
  assert.equal(fetched.headers.trailer, undefined);
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "completed", upstreamStatus: 200 },
  ]);
});

test("a response that writeHead rejects after storing a header is answered with a well-formed 503", async () => {
  const { socket, instance, state, listener, closed } = await startGateway({
    handler: (_request, response) => {
      response.writeHead(200, { "content-length": 2 }).end("ok");
    },
    tls: false,
  });
  captureStderr();
  listener.on("request", (_request, reply) => {
    spyOn(reply, "writeHead").mockImplementationOnce(() => {
      reply.setHeader("content-length", "2");
      throw new Error("a header that writeHead rejects");
    });
  });
  const audit = recordFinishes(state);
  const broken = await within(
    "the response",
    send(
      socket,
      "GET",
      "/shields/dotfiles.git/info/refs?service=git-upload-pack",
    ),
  );
  await within("the audit row", audit.first);
  await within("the gateway's response to close", closed());
  assert.equal(broken.status, 503);
  assert.match(broken.body, /gateway request failed/);
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "gateway-error", upstreamStatus: null },
  ]);
});

test("a request that fails after its headers were sent ends the connection, so the requests pipelined around it are not answered", async () => {
  const clientGone = signal();
  const allArrived = signal();
  const relayed = signal();
  let arrivals = 0;
  const { socket, instance, state, listener, closed } = await startGateway({
    handler: (request, response) => {
      arrivals += 1;
      if (arrivals === 3) {
        allArrived.resolve();
      }
      if (request.headers["user-agent"] === "fails") {
        response.writeHead(200, { "content-length": 100_000 });
        response.write("partial");
        void Promise.all([allArrived.promise, relayed.promise]).then(() => {
          request.socket.destroy();
        });
      } else {
        void clientGone.promise.then(() => {
          response.writeHead(200, { "content-length": 2 }).end("ok");
        });
      }
    },
    tls: false,
  });
  listener.on("request", (request, reply) => {
    if (request.headers["user-agent"] === "fails") {
      reply.once("pipe", relayed.resolve);
    }
  });
  captureStderr();
  const audit = recordFinishes(state, 3);
  const get = (agent: string): string =>
    `GET /shields/dotfiles.git/info/refs?service=git-upload-pack HTTP/1.1\r\nhost: github.com\r\nuser-agent: ${agent}\r\n\r\n`;
  const received = await exchange(
    socket,
    "github.com",
    get("before") + get("fails") + get("after"),
  );
  clientGone.resolve();
  await within("the gateway's responses to close", closed());
  await within("the audit rows", audit.all);
  assert.equal(arrivals, 3);
  assert.equal(received, "");
  assert.deepEqual(
    auditRows(state, instance)
      .map(({ outcome }) => outcome)
      .toSorted((a, b) => a.localeCompare(b)),
    ["gateway-error", "interrupted", "interrupted"],
  );
});

test("a client that leaves mid-body is audited as interrupted and the upstream request is aborted", async () => {
  const upstreamClosed = signal();
  const { socket, instance, state, closed } = await startGateway({
    handler: (request, response) => {
      request.socket.once("close", upstreamClosed.resolve);
      response.writeHead(200, { "content-length": 100_000 });
      response.write("partial");
    },
    tls: false,
  });
  const audit = recordFinishes(state);
  const { request, firstData } = open(socket);
  await within("the first byte of the body", firstData);
  request.destroy();
  await within("the audit row", audit.first);
  await within("the upstream connection to close", upstreamClosed.promise);
  await within("the gateway's response to close", closed());
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "interrupted", upstreamStatus: 200 },
  ]);
  assert.deepEqual(audit.calls, [{ status: 200, outcome: "interrupted" }]);
});

test("a client that leaves before the upstream answers is audited as interrupted and the upstream request is aborted", async () => {
  const asked = signal();
  const upstreamClosed = signal();
  const { socket, instance, state, closed } = await startGateway({
    handler: (request) => {
      asked.resolve();
      request.socket.once("close", upstreamClosed.resolve);
    },
    tls: false,
  });
  const audit = recordFinishes(state);
  const { request, response } = open(socket);
  const hungUp = assert.rejects(response, { message: "socket hang up" });
  await within("the upstream to receive the request", asked.promise);
  request.destroy();
  await within("the client's request to fail", hungUp);
  await within("the audit row", audit.first);
  await within("the upstream connection to close", upstreamClosed.promise);
  await within("the gateway's response to close", closed());
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "interrupted", upstreamStatus: null },
  ]);
  assert.deepEqual(audit.calls, [{ status: null, outcome: "interrupted" }]);
});

for (const [name, mode] of [
  ["a GET", "get"],
  ["a POST that arrived whole", "post"],
] as const) {
  test(`a client that leaves while its token is being fetched (${name}) is audited as interrupted and never reaches the upstream`, async () => {
    const { socket, instance, state, auth, incoming, closed } =
      await startGateway();
    const audit = recordFinishes(state);
    const asked = signal();
    const resume = signal();
    defer(resume.resolve);
    spyOn(auth, "token").mockImplementation(async (): Promise<Secret> => {
      asked.resolve();
      await resume.promise;
      return new Secret("ghu_secret");
    });
    const { request, response } = open(socket, mode);
    const hungUp = assert.rejects(response, { message: "socket hang up" });
    await within("the gateway to ask for a token", asked.promise);
    request.destroy();
    await within("the client's request to fail", hungUp);
    await within("the gateway's response to close", closed());
    resume.resolve();
    await within("the audit row", audit.first);
    assert.deepEqual(auditRows(state, instance), [
      { outcome: "interrupted", upstreamStatus: null },
    ]);
    assert.deepEqual(audit.calls, [{ status: null, outcome: "interrupted" }]);
    assert.deepEqual(incoming, []);
  });
}

for (const [name, mode] of [
  ["a GET", "get"],
  ["a POST that arrived whole", "post"],
] as const) {
  test(`a client whose socket is destroyed as its token arrives (${name}) is not forwarded over a warm upstream connection`, async () => {
    const { socket, instance, state, auth, listener, incoming, closed } =
      await startGateway();
    const target = "/shields/dotfiles.git/info/refs?service=git-upload-pack";
    const warm = await send(socket, "GET", target);
    assert.equal(warm.status, 200);
    const audit = recordFinishes(state);
    let serverSide: Socket | undefined;
    listener.prependOnceListener("request", (request) => {
      serverSide = request.socket;
    });
    spyOn(auth, "token").mockImplementation((): Promise<Secret> => {
      serverSide?.destroy();
      return Promise.resolve(new Secret("ghu_secret"));
    });
    const { request, response } = open(socket, mode);
    const hungUp = assert.rejects(response, { message: "socket hang up" });
    await within("the client's request to fail", hungUp);
    await within("the audit row", audit.first);
    await within("the gateway's response to close", closed());
    request.destroy();
    const sentinel = await send(socket, "GET", target);
    assert.equal(sentinel.status, 200);
    assert.deepEqual(
      auditRows(state, instance).filter(
        ({ outcome }) => outcome === "interrupted",
      ),
      [{ outcome: "interrupted", upstreamStatus: null }],
    );
    assert.deepEqual(audit.calls, [
      { status: null, outcome: "interrupted" },
      { status: 200, outcome: "completed" },
    ]);
    assert.deepEqual(
      incoming.map(({ target: sent }) => sent),
      [target, target],
    );
  });
}

test("a client whose socket is destroyed as the answer is relayed to it is audited as interrupted", async () => {
  const { socket, instance, state, listener, closed } = await startGateway();
  const audit = recordFinishes(state);
  listener.prependOnceListener("request", (request, reply) => {
    reply.once("pipe", () => {
      request.socket.destroy();
    });
  });
  const { response } = open(socket);
  assert.equal(
    (await within("the client's response to end", response)).complete,
    false,
  );
  await within("the audit row", audit.first);
  await within("the gateway's response to close", closed());
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "interrupted", upstreamStatus: 200 },
  ]);
  assert.deepEqual(audit.calls, [{ status: 200, outcome: "interrupted" }]);
});

test("a client that leaves while uploading is audited as interrupted and the upstream request is aborted", async () => {
  const asked = signal();
  const upstreamClosed = signal();
  const { socket, instance, state, closed } = await startGateway({
    handler: (request) => {
      request.resume();
      asked.resolve();
      request.socket.once("close", upstreamClosed.resolve);
    },
    tls: false,
  });
  const audit = recordFinishes(state);
  const { request, response } = open(socket, "upload");
  const hungUp = assert.rejects(response, { message: "socket hang up" });
  await within("the upstream to receive the request", asked.promise);
  request.destroy();
  await within("the client's request to fail", hungUp);
  await within("the audit row", audit.first);
  await within("the upstream connection to close", upstreamClosed.promise);
  await within("the gateway's response to close", closed());
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "interrupted", upstreamStatus: null },
  ]);
  assert.deepEqual(audit.calls, [{ status: null, outcome: "interrupted" }]);
});

test("a client that leaves while its push commands are being read is audited as interrupted, not denied", async () => {
  const { socket, instance, state, listener, incoming, closed } =
    await startGateway();
  const stderr = captureStderr();
  const audit = recordFinishes(state);
  const requested = signal();
  listener.on("request", requested.resolve);
  const { request, response } = open(socket, "push");
  const hungUp = assert.rejects(response, { message: "socket hang up" });
  await within("the gateway to receive the request", requested.promise);
  request.destroy();
  await within("the client's request to fail", hungUp);
  await within("the audit row", audit.first);
  await within("the gateway's response to close", closed());
  assert.deepEqual(
    state.logs(instance.id).map(({ allowed, operation, reason, outcome }) => ({
      allowed,
      operation,
      reason,
      outcome,
    })),
    [
      {
        allowed: false,
        operation: "unknown",
        reason: "request aborted",
        outcome: "interrupted",
      },
    ],
  );
  assert.deepEqual(audit.calls, [{ status: null, outcome: "interrupted" }]);
  assert.deepEqual(incoming, []);
  assert.deepEqual(stderr, []);
});

test("a client that leaves while the rest of a denied push is being read does not crash the gateway", async () => {
  const { socket, instance, state, closed } = await startGateway();
  const audit = recordFinishes(state);
  const { request, response } = open(socket, "deniedPush");
  const hungUp = assert.rejects(response, { message: "socket hang up" });
  await within("the audit row", audit.first);
  request.destroy();
  await within("the client's request to fail", hungUp);
  await within("the gateway's response to close", closed());
  // Yield so an unhandled rejection from the gateway is reported while this
  // test is still running.
  await nextTurn();
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "denied", upstreamStatus: null },
  ]);
  assert.deepEqual(audit.calls, [{ status: null, outcome: "denied" }]);
});

test("a failed listener refresh does not fail the refreshes queued behind it", async () => {
  const { gateway, state } = await startGateway();
  spyOn(state, "active").mockImplementationOnce((): never => {
    throw new Error("state unavailable");
  });
  const settled = await Promise.allSettled([
    gateway.refresh(),
    gateway.refresh(),
  ]);
  assert.deepEqual(
    settled.map(({ status }) => status),
    ["rejected", "fulfilled"],
  );
});

test("an upstream that answers before the upload ends has its request aborted when the client connection closes", async () => {
  const upstreamClosed = signal();
  const { socket, instance, state, closed } = await startGateway({
    handler: (request, response) => {
      request.socket.once("close", upstreamClosed.resolve);
      response.writeHead(200, { "content-length": 2 }).end("ok");
    },
    tls: false,
  });
  const audit = recordFinishes(state);
  const { response } = open(socket, "upload");
  const fetched = await within("the client's response to close", response);
  await within("the audit row", audit.first);
  await within("the upstream connection to close", upstreamClosed.promise);
  await within("the gateway's response to close", closed());
  assert.deepEqual(fetched, { status: 200, body: "ok", complete: true });
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "completed", upstreamStatus: 200 },
  ]);
  assert.deepEqual(audit.calls, [{ status: 200, outcome: "completed" }]);
});

test("an upstream that answers before the upload ends has its request aborted when a keep-alive client leaves", async () => {
  const upstreamClosed = signal();
  const { socket, instance, state, listener, closed } = await startGateway({
    handler: (request, response) => {
      request.socket.once("close", upstreamClosed.resolve);
      response.writeHead(403, { "content-length": 2 }).end("no");
    },
    tls: false,
  });
  let clientSide: Socket | undefined;
  listener.prependOnceListener("request", (request) => {
    clientSide = request.socket;
  });
  const audit = recordFinishes(state);
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const { request, response } = open(socket, "upload", agent);
  const fetched = await within("the client's response to close", response);
  await within("the audit row", audit.first);
  await within("the gateway's response to close", closed());
  assert.equal(clientSide?.destroyed, false);
  request.destroy();
  await within("the upstream connection to close", upstreamClosed.promise);
  assert.deepEqual(fetched, { status: 403, body: "no", complete: true });
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "completed", upstreamStatus: 403 },
  ]);
  assert.deepEqual(audit.calls, [{ status: 403, outcome: "completed" }]);
});

test("an upstream that answers before the upload ends keeps receiving the rest of the upload", async () => {
  const uploaded = signal();
  let received = 0;
  const { socket, state, closed } = await startGateway({
    handler: (request, response) => {
      request.on("data", (chunk: Buffer) => {
        received += chunk.length;
      });
      request.once("end", uploaded.resolve);
      response.writeHead(200, { "content-length": 2 }).end("ok");
    },
    tls: false,
  });
  const audit = recordFinishes(state);
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const { request, response } = open(socket, "upload", agent);
  await within("the client's response to close", response);
  await within("the audit row", audit.first);
  await within("the gateway's response to close", closed());
  const rest = Buffer.alloc(8192, "a");
  request.end(rest);
  await within("the upstream to receive the whole upload", uploaded.promise);
  assert.equal(received, "0000".length + rest.length);
});

function watchCloseListeners(listener: https.Server): {
  connections: Set<Socket>;
  counts: number[];
  finished: number[];
} {
  const connections = new Set<Socket>();
  const counts: number[] = [];
  const finished: number[] = [];
  listener.prependListener("request", (request, response) => {
    connections.add(request.socket);
    counts.push(request.socket.listenerCount("close"));
    response.once("finish", () => {
      finished.push(request.socket.listenerCount("close"));
    });
  });
  return { connections, counts, finished };
}

test("GraphQL queries in sequence on one connection leave no listeners behind on its socket", async () => {
  const { socket, listener } = await startGateway();
  const watched = watchCloseListeners(listener);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  defer(() => {
    agent.destroy();
  });
  for (let round = 0; round < 8; round += 1) {
    const query = await send(
      socket,
      "POST",
      "/graphql",
      Buffer.from(
        JSON.stringify({
          query:
            '{ repo_000: repository(owner: "shields", name: "dotfiles") { name } }',
          variables: null,
        }),
      ),
      "api.github.com",
      {},
      agent,
    );
    assert.equal(query.status, 200);
  }
  assert.equal(watched.connections.size, 1);
  assert.equal(new Set(watched.counts).size, 1);
});

test("uploads in sequence on one connection leave no listeners behind on its socket", async () => {
  const uploads = Array.from({ length: 8 }, () => signal());
  let forwarded = 0;
  const { socket, listener } = await startGateway({
    handler: (request, response) => {
      uploads[forwarded]?.resolve();
      forwarded += 1;
      request.resume();
      request.once("end", () => {
        response.writeHead(200, { "content-length": 2 }).end("ok");
      });
    },
    tls: false,
  });
  const watched = watchCloseListeners(listener);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  defer(() => {
    agent.destroy();
  });
  for (const upload of uploads) {
    const request = https.request({
      socketPath: socket,
      servername: "github.com",
      rejectUnauthorized: false,
      agent,
      method: "POST",
      path: "/shields/dotfiles.git/git-upload-pack",
      headers: { host: "github.com" },
    });
    const answered = new Promise<void>((resolve, reject) => {
      request.once("error", reject);
      request.once("response", (incoming) => {
        incoming.resume();
        incoming.once("end", resolve);
      });
    });
    request.write("0000");
    await within("the gateway to forward the upload", upload.promise);
    request.end("0000");
    await within("the response to end", answered);
  }
  assert.equal(watched.connections.size, 1);
  assert.equal(new Set(watched.counts).size, 1);
});

test("uploads that fail in sequence each close their connection", async () => {
  const { socket, listener } = await startGateway({
    handler: (request) => {
      request.socket.destroy();
    },
    tls: false,
  });
  captureStderr();
  const watched = watchCloseListeners(listener);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  defer(() => {
    agent.destroy();
  });
  for (let round = 0; round < 8; round += 1) {
    const request = https.request({
      socketPath: socket,
      servername: "github.com",
      rejectUnauthorized: false,
      agent,
      method: "POST",
      path: "/shields/dotfiles.git/git-upload-pack",
      headers: { host: "github.com" },
    });
    const failed = signal();
    const answered = new Promise<number>((resolve, reject) => {
      request.once("error", reject);
      request.once("response", (incoming) => {
        failed.resolve();
        incoming.resume();
        incoming.once("end", () => {
          resolve(incoming.statusCode ?? 0);
        });
      });
    });
    request.write("0000");
    await within("the gateway to answer the failed upload", failed.promise);
    request.end("0000");
    assert.equal(await within("the response to end", answered), 503);
  }
  assert.equal(watched.connections.size, 8);
});

function accepting(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const connection = connect(socketPath);
    connection.once("connect", () => {
      connection.destroy();
      resolve(true);
    });
    connection.once("error", () => {
      resolve(false);
    });
  });
}

async function holdAuthorization(): Promise<
  Awaited<ReturnType<typeof startGateway>> & {
    events: string[];
    release: () => void;
  }
> {
  const started = await startGateway();
  const events: string[] = [];
  const asked = signal();
  const resume = signal();
  defer(resume.resolve);
  spyOn(started.auth, "token").mockImplementation(async (): Promise<Secret> => {
    asked.resolve();
    await resume.promise;
    events.push("token");
    return new Secret("ghu_secret");
  });
  const { request, response } = open(started.socket);
  const hungUp = assert.rejects(response, { message: "socket hang up" });
  await within("the gateway to ask for a token", asked.promise);
  request.destroy();
  await within("the client's request to fail", hungUp);
  await within("the gateway's response to close", started.closed());
  return { ...started, events, release: resume.resolve };
}

test("stop() waits for a request whose client left while it was authorizing, so its audit row is written before the database closes", async () => {
  const { gateway, state, instance, listener, events, release } =
    await holdAuthorization();
  const audit = recordFinishes(state);
  const decisions = spyOn(state, "logDecision");
  const shutdown = (async () => {
    await gateway.stop();
    events.push("stopped");
    const rows = auditRows(state, instance);
    state.close();
    return rows;
  })();
  await within("the listener to close", once(listener, "close"));
  // A stop() that does not wait for requests has resolved by now.
  await nextTurn();
  release();
  const rows = await within("the gateway to stop", shutdown);
  // Yield so a late write to the closed database is reported while this test
  // is still running.
  await nextTurn();
  assert.deepEqual(
    decisions.mock.results.map(({ type }) => type),
    ["return"],
  );
  assert.deepEqual(events, ["token", "stopped"]);
  assert.deepEqual(rows, [{ outcome: "interrupted", upstreamStatus: null }]);
  assert.deepEqual(audit.calls, [{ status: null, outcome: "interrupted" }]);
});

test("every one of several concurrent stop() calls waits for the in-flight requests", async () => {
  const { gateway, state, instance, listener, events, release } =
    await holdAuthorization();
  const shutdown = Promise.all(
    [0, 1, 2].map(async (call) => {
      await gateway.stop();
      events.push(`stopped ${String(call)}`);
      return auditRows(state, instance);
    }),
  );
  await within("the listener to close", once(listener, "close"));
  await nextTurn();
  release();
  const rows = await within("the gateway to stop", shutdown);
  assert.equal(events[0], "token");
  assert.deepEqual(
    events.slice(1).toSorted((a, b) => a.localeCompare(b)),
    ["stopped 0", "stopped 1", "stopped 2"],
  );
  assert.deepEqual(
    rows,
    Array.from({ length: 3 }, () => [
      { outcome: "interrupted", upstreamStatus: null },
    ]),
  );
});

for (const { name, scenario, events, finishes } of [
  {
    name: "a request that fails while stop() waits for it is still reported as an unhandled rejection, once",
    scenario: "interrupted",
    events: ["token", "stopped"],
    finishes: ["interrupted"],
  },
  {
    name: "a failed audit write for a relayed response is reported as an unhandled rejection, once, and is not retried as a gateway error",
    scenario: "completed",
    events: ["token", "stopped"],
    finishes: ["completed"],
  },
  {
    name: "a failed audit write for the health check is reported as an unhandled rejection, once, and is not retried as a gateway error",
    scenario: "health",
    events: ["stopped"],
    finishes: ["completed"],
  },
]) {
  test(
    name,
    () => {
      const result = spawnSync(
        process.execPath,
        [
          path.join(import.meta.dirname, "stop-rejection.fixture.ts"),
          certificate,
          key,
          scenario,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        events,
        rejections: ["audit write failed"],
        finishes,
      });
    },
    60_000,
  );
}

function holdNextServer(created: Mock<typeof https.createServer>): {
  starting: Promise<undefined>;
  proceed: () => void;
} {
  const starting = signal();
  const proceed = signal();
  created.mockImplementationOnce(((
    ...args: Parameters<typeof https.createServer>
  ) => {
    const server = createHttpsServer(...args);
    const emit = server.emit.bind(server);
    server.emit = (event: string | symbol, ...rest: unknown[]) => {
      if (event !== "listening") {
        return emit(event, ...rest);
      }
      starting.resolve();
      void proceed.promise.then(() => emit(event, ...rest));
      return true;
    };
    return server;
  }) as typeof https.createServer);
  return { starting: starting.promise, proceed: proceed.resolve };
}

function requestSync(adminSocket: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const sync = httpRequest(
      { socketPath: adminSocket, path: "/sync", method: "POST", agent: false },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve(response.statusCode ?? 0);
        });
      },
    );
    sync.once("error", reject);
    sync.end();
  });
}

interface Intervals {
  tick: (ms: number) => void;
}

function mockIntervals(): Intervals {
  const registered = new Map<object, { callback: () => void; delay: number }>();
  const clear = clearInterval;
  spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
    delay: number,
  ) => {
    const handle = {
      ref: () => handle,
      unref: () => handle,
      hasRef: () => true,
      refresh: () => handle,
    };
    registered.set(handle, { callback, delay });
    return handle;
  }) as unknown as typeof setInterval);
  spyOn(globalThis, "clearInterval").mockImplementation(((
    handle: Parameters<typeof clearInterval>[0],
  ) => {
    if (typeof handle !== "object" || !registered.delete(handle)) {
      clear(handle);
    }
  }) as typeof clearInterval);
  return {
    tick: (ms) => {
      for (const { callback, delay } of registered.values()) {
        for (let elapsed = delay; elapsed <= ms; elapsed += delay) {
          callback();
        }
      }
    },
  };
}

interface RefreshRace {
  name: string;
  servers: number;
  race: (context: {
    gateway: Gateway;
    state: State;
    created: Mock<typeof https.createServer>;
    adminSocket: string;
    intervals: Intervals;
  }) => Promise<void>;
}

for (const { name, servers, race } of [
  {
    name: "stop() begins after it read the active VMs",
    servers: 1,
    race: async ({ gateway, state }) => {
      const stops: Promise<void>[] = [];
      const active = state.active.bind(state);
      spyOn(state, "active").mockImplementationOnce((): Instance[] => {
        stops.push(gateway.stop());
        return active();
      });
      await gateway.refresh();
      await Promise.all(stops);
    },
  },
  {
    name: "stop() begins before it runs",
    servers: 1,
    race: async ({ gateway }) => {
      await Promise.all([gateway.refresh(), gateway.stop()]);
    },
  },
  {
    name: "stop() begins while its server is starting",
    servers: 2,
    race: async ({ gateway, created }) => {
      const held = holdNextServer(created);
      const refreshed = gateway.refresh();
      await within("the new server to start", held.starting);
      const stopped = gateway.stop();
      held.proceed();
      await Promise.all([refreshed, stopped]);
    },
  },
  {
    name: "stop() begins while the periodic refresh's server is starting",
    servers: 2,
    race: async ({ gateway, created, intervals }) => {
      const held = holdNextServer(created);
      intervals.tick(60_000);
      await within("the new server to start", held.starting);
      const stopped = gateway.stop();
      held.proceed();
      await stopped;
    },
  },
  {
    name: "stop() begins while a /sync request's server is starting",
    servers: 2,
    race: async ({ gateway, created, adminSocket }) => {
      const held = holdNextServer(created);
      const synced = requestSync(adminSocket);
      await within("the new server to start", held.starting);
      const stopped = gateway.stop();
      held.proceed();
      assert.equal(await within("the /sync response", synced), 200);
      await stopped;
    },
  },
] satisfies RefreshRace[]) {
  test(`a listener refresh in flight when ${name} leaves no listener behind`, async () => {
    const intervals = mockIntervals();
    const { socket, gateway, state, created } = await startGateway();
    defer(() => {
      for (const result of created.mock.results) {
        if (result.type === "return") {
          result.value.close();
        }
      }
    });
    const added = path.join(path.dirname(socket), "added.sock");
    const adminSocket = path.join(path.dirname(socket), "admin.sock");
    state.register("lima:added", added, "tester");
    await race({ gateway, state, created, adminSocket, intervals });
    await gateway.refresh();
    assert.equal(await accepting(added), false);
    assert.equal(created.mock.calls.length, servers);
    assert.deepEqual(
      created.mock.results.map((result) =>
        result.type === "return" ? result.value.listening : undefined,
      ),
      Array.from({ length: servers }, () => false),
    );
  });
}

function unstartedGateway(
  sockets: string[],
  adminSocket = "admin.sock",
): {
  root: string;
  gateway: Gateway;
  created: Mock<typeof https.createServer>;
} {
  const root = mkdtempSync(path.join(tmpdir(), "cog-server-"));
  const state = new State(path.join(root, "state"));
  const secrets = path.join(root, "secrets");
  mkdirSync(secrets);
  defer(() => {
    state.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const [index, socket] of sockets.entries()) {
    state.register(
      `lima:vm${String(index)}`,
      path.join(root, socket),
      "tester",
    );
  }
  const gateway = new Gateway(state, new AppAuth(secrets), {
    cert: certificate,
    key,
    adminSocket: path.join(root, adminSocket),
  });
  const created = spyOn(https, "createServer");
  defer(() => gateway.stop());
  return { root, gateway, created };
}

for (const { name, listener, admin, starts } of [
  {
    name: "before start()",
    listener: "work.sock",
    admin: "admin.sock",
    starts: false,
  },
  {
    name: "after start() failed to open a VM listener",
    listener: "x/work.sock",
    admin: "admin.sock",
    starts: true,
  },
  {
    name: "after start() failed to open the admin socket",
    listener: "work.sock",
    admin: "x/admin.sock",
    starts: true,
  },
]) {
  test(`stop() ${name} and again afterwards does not throw, and the stopped gateway cannot start`, async () => {
    const { root, gateway } = unstartedGateway([listener], admin);
    if (starts) {
      await assert.rejects(gateway.start(), {
        code: /^(ENOENT|EACCES)$/,
        syscall: "listen",
      });
    }
    await gateway.stop();
    await gateway.stop();
    await assert.rejects(gateway.start(), { message: "gateway is stopped" });
    assert.equal(await accepting(path.join(root, listener)), false);
    assert.equal(await accepting(path.join(root, admin)), false);
  });
}

for (const { name, sockets, admin } of [
  {
    name: "a later VM listener cannot be opened",
    sockets: ["first.sock", "gone/second.sock"],
    admin: "admin.sock",
  },
  {
    name: "the admin socket cannot be opened",
    sockets: ["first.sock"],
    admin: "gone/admin.sock",
  },
]) {
  test(`start() fails with the original error and leaves nothing listening when ${name}`, async () => {
    const { root, gateway, created } = unstartedGateway(sockets, admin);
    await assert.rejects(gateway.start(), { syscall: "listen" });
    assert.equal(created.mock.calls.length, sockets.length);
    assert.equal(await accepting(path.join(root, "first.sock")), false);
    assert.equal(await accepting(path.join(root, admin)), false);
    assert.deepEqual(
      created.mock.results.map((result) =>
        result.type === "return" ? result.value.listening : undefined,
      ),
      sockets.map(() => false),
    );
  });
}

function interceptAdmin(intercept: (server: http.Server) => void): void {
  spyOn(http, "createServer").mockImplementation(((
    ...args: Parameters<typeof http.createServer>
  ) => {
    const server = createHttpServer(...args);
    intercept(server);
    return server;
  }) as typeof http.createServer);
}

interface StartRace {
  name: string;
  arm: (context: {
    gateway: Gateway;
    created: Mock<typeof https.createServer>;
    stops: Promise<void>[];
  }) => {
    race?: () => Promise<void>;
    onAdmin?: (server: http.Server) => void;
  };
}

const startRaces: StartRace[] = [
  {
    name: "start() is waiting for its first refresh",
    arm: ({ gateway, stops }) => ({
      race: () => {
        stops.push(gateway.stop());
        return Promise.resolve();
      },
    }),
  },
  {
    name: "a VM listener is opening",
    arm: ({ gateway, created, stops }) => {
      const held = holdNextServer(created);
      return {
        race: async () => {
          await within("the VM listener to open", held.starting);
          stops.push(gateway.stop());
          held.proceed();
        },
      };
    },
  },
  {
    name: "the admin server has just been asked to listen",
    arm: ({ gateway, stops }) => ({
      onAdmin: (server) => {
        const listen = server.listen.bind(server);
        server.listen = ((...args: Parameters<typeof server.listen>) => {
          const result = listen(...args);
          stops.push(gateway.stop());
          return result;
        }) as typeof server.listen;
      },
    }),
  },
  {
    name: "the admin server emits listening",
    arm: ({ gateway, stops }) => ({
      onAdmin: (server) => {
        const emit = server.emit.bind(server);
        server.emit = (event: string | symbol, ...rest: unknown[]) => {
          if (event === "listening") {
            stops.push(gateway.stop());
          }
          return emit(event, ...rest);
        };
      },
    }),
  },
];

for (const { name, arm } of startRaces) {
  test(`stop() while ${name} makes start() fail and leaves nothing listening or scheduled`, async () => {
    const intervals = mockIntervals();
    const { root, gateway, created } = unstartedGateway(["vm.sock"]);
    const refresh = spyOn(gateway, "refresh");
    const stops: Promise<void>[] = [];
    const { race, onAdmin } = arm({ gateway, created, stops });
    const admins: http.Server[] = [];
    interceptAdmin((server) => {
      admins.push(server);
      onAdmin?.(server);
    });
    const started = assert.rejects(gateway.start(), {
      message: "gateway is stopped",
    });
    await race?.();
    await within("start() to settle", started);
    assert.equal(stops.length, 1);
    await within("stop()", Promise.all(stops));
    assert.equal(admins.length, onAdmin ? 1 : 0);
    assert.equal(await accepting(path.join(root, "vm.sock")), false);
    assert.equal(await accepting(path.join(root, "admin.sock")), false);
    intervals.tick(60_000);
    await nextTurn();
    assert.equal(refresh.mock.calls.length, 1);
  });
}

test("a second start() fails without touching the gateway that is starting or started", async () => {
  const { root, gateway } = unstartedGateway(["vm.sock"]);
  const admins = spyOn(http, "createServer");
  const first = gateway.start();
  await assert.rejects(gateway.start(), {
    message: "gateway is already started",
  });
  await first;
  await assert.rejects(gateway.start(), {
    message: "gateway is already started",
  });
  assert.equal(admins.mock.calls.length, 1);
  assert.equal(await requestSync(path.join(root, "admin.sock")), 200);
});

function connectionCount(server: https.Server): Promise<number> {
  return promisify(server.getConnections.bind(server))();
}

function holdEvent(
  emitter: EventEmitter,
  name: string,
  until: Promise<unknown>,
  reached?: () => void,
): void {
  const emit = emitter.emit.bind(emitter);
  emitter.emit = (event: string | symbol, ...rest: unknown[]) => {
    if (event !== name) {
      return emit(event, ...rest);
    }
    reached?.();
    void until.then(() => emit(event, ...rest));
    return true;
  };
}

test("the runtime removes a VM's socket file when its listener is retired and when the gateway stops", async () => {
  const { socket, gateway, state } = await startGateway();
  const added = path.join(path.dirname(socket), "added.sock");
  state.register("lima:added", added, "tester");
  await gateway.refresh();
  assert.equal(existsSync(socket), true);
  assert.equal(existsSync(added), true);
  state.disable("lima:work", "tester");
  await gateway.refresh();
  assert.equal(existsSync(socket), false);
  assert.equal(existsSync(added), true);
  await gateway.stop();
  assert.equal(existsSync(added), false);
});

test("stop() waits for the server of a VM that was disabled, and for its idle keep-alive connections to end", async () => {
  const { socket, gateway, state, auth, listener } = await startGateway();
  listener.keepAliveTimeout = 600_000;
  const lingering = signal();
  defer(lingering.resolve);
  holdEvent(listener, "close", lingering.promise);
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const asked = signal();
  const resume = signal();
  defer(resume.resolve);
  spyOn(auth, "token").mockImplementation(async (): Promise<Secret> => {
    asked.resolve();
    await resume.promise;
    return new Secret("ghu_secret");
  });
  const { response } = open(socket, "get", agent);
  await within("the gateway to ask for a token", asked.promise);
  state.disable("lima:work", "tester");
  await gateway.refresh();
  assert.equal(listener.listening, false);
  assert.equal(await connectionCount(listener), 1);
  let closed = false;
  listener.once("close", () => {
    closed = true;
  });
  const stopping = gateway.stop();
  resume.resolve();
  assert.equal((await within("the response", response)).status, 403);
  let stopped = false;
  void stopping.then(() => {
    stopped = true;
  });
  await nextTurn();
  await nextTurn();
  assert.equal(stopped, false);
  lingering.resolve();
  await within("stop()", stopping);
  assert.equal(closed, true);
  assert.equal(await connectionCount(listener), 0);
});

test("stop() lets a transfer in flight finish and then ends its keep-alive connection without waiting for the keep-alive timeout", async () => {
  const finish = signal();
  const { socket, gateway, listener } = await startGateway({
    handler: (_request, response) => {
      response.writeHead(200, { "content-length": 2 });
      response.write("a");
      void finish.promise.then(() => response.end("b"));
    },
    tls: false,
  });
  listener.keepAliveTimeout = 600_000;
  defer(finish.resolve);
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const { firstData, response } = open(socket, "get", agent);
  await within("the first part of the response", firstData);
  let stopped = false;
  const stopping = (async () => {
    await gateway.stop();
    stopped = true;
  })();
  await nextTurn();
  await nextTurn();
  assert.equal(stopped, false);
  finish.resolve();
  assert.deepEqual(await within("the response", response), {
    status: 200,
    body: "ab",
    complete: true,
  });
  await within("stop()", stopping);
  assert.equal(await connectionCount(listener), 0);
});

test("overlapping stop() calls during start() are one shutdown that waits for start() to fail and leaves nothing listening", async () => {
  const { root, gateway, created } = unstartedGateway(["vm.sock"]);
  const held = holdNextServer(created);
  const started = assert.rejects(gateway.start(), {
    message: "gateway is stopped",
  });
  await within("the VM listener to open", held.starting);
  const stops = [gateway.stop(), gateway.stop()];
  assert.equal(stops[0], stops[1]);
  held.proceed();
  await within("start() to settle", started);
  await within("stop()", Promise.all(stops));
  await gateway.stop();
  assert.equal(await accepting(path.join(root, "vm.sock")), false);
  assert.equal(await accepting(path.join(root, "admin.sock")), false);
});

function holdRequests(listener: https.Server): {
  parsed: Promise<undefined>;
  deliver: () => void;
} {
  const parsed = signal();
  const delivered = signal();
  defer(delivered.resolve);
  holdEvent(listener, "request", delivered.promise, parsed.resolve);
  return { parsed: parsed.promise, deliver: delivered.resolve };
}

test("a request that is dispatched once stop() has begun is answered with Connection: close", async () => {
  const { socket, gateway, listener } = await startGateway();
  const held = holdRequests(listener);
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const answered = send(
    socket,
    "GET",
    "/shields/dotfiles.git/info/refs?service=git-upload-pack",
    Buffer.alloc(0),
    "github.com",
    {},
    agent,
  );
  await within("the request to be parsed", held.parsed);
  const stopping = gateway.stop();
  held.deliver();
  const response = await within("the response", answered);
  assert.equal(response.status, 200);
  assert.equal(response.headers.connection, "close");
  await within("stop()", stopping);
});

test("stop() waits for a request that is dispatched after it closed the idle connections, so its audit row is written before the database closes", async () => {
  const { socket, gateway, state, instance, auth, listener, closed } =
    await startGateway();
  const events: string[] = [];
  const asked = signal();
  const resume = signal();
  defer(resume.resolve);
  spyOn(auth, "token").mockImplementation(async (): Promise<Secret> => {
    asked.resolve();
    await resume.promise;
    events.push("token");
    return new Secret("ghu_secret");
  });
  const held = holdRequests(listener);
  const { request, response } = open(socket);
  const hungUp = assert.rejects(response, { message: "socket hang up" });
  await within("the request to be parsed", held.parsed);
  const audit = recordFinishes(state);
  const decisions = spyOn(state, "logDecision");
  const shutdown = (async () => {
    await gateway.stop();
    events.push("stopped");
    const rows = auditRows(state, instance);
    state.close();
    return rows;
  })();
  await nextTurn();
  held.deliver();
  await within("the gateway to ask for a token", asked.promise);
  const closing = once(listener, "close");
  request.destroy();
  await within("the client's request to fail", hungUp);
  await within("the gateway's response to close", closed());
  await within("the listener to close", closing);
  // A stop() that does not wait for requests has resolved by now.
  await nextTurn();
  resume.resolve();
  const rows = await within("the gateway to stop", shutdown);
  // Yield so a late write to the closed database is reported while this test
  // is still running.
  await nextTurn();
  assert.deepEqual(
    decisions.mock.results.map(({ type }) => type),
    ["return"],
  );
  assert.deepEqual(events, ["token", "stopped"]);
  assert.deepEqual(rows, [{ outcome: "interrupted", upstreamStatus: null }]);
  assert.deepEqual(audit.calls, [{ status: null, outcome: "interrupted" }]);
});

test("stop() does not sweep a server that had no request in flight, because a second sweep resets a connection still sending its last response", async () => {
  const { gateway, listener } = await startGateway();
  const sweep = spyOn(listener, "closeIdleConnections");
  await gateway.stop();
  assert.equal(sweep.mock.calls.length, 0);
});

test("stop() ends a refused upload that a disabled VM never finishes, without waiting for it", async () => {
  const { socket, gateway, state } = await startGateway();
  const client = tlsConnect({
    path: socket,
    servername: "github.com",
    rejectUnauthorized: false,
  });
  defer(() => {
    client.destroy();
  });
  const failures: Error[] = [];
  client.on("error", (error) => {
    failures.push(error);
  });
  const refused = signal();
  client.once("data", refused.resolve);
  client.write(
    "POST /shields/dotfiles.git/git-receive-pack HTTP/1.1\r\nhost: example.invalid\r\ncontent-length: 1000\r\n\r\nx",
  );
  await within("the refusal", refused.promise);
  state.disable("lima:work", "tester");
  await gateway.refresh();
  await within("stop()", gateway.stop());
});

test("stop() does not wait for a connection that never completes its TLS handshake", async () => {
  const { socket, gateway, listener } = await startGateway();
  for (const prefix of [Buffer.alloc(0), Buffer.from([0x16, 0x03, 0x01])]) {
    const arrived = once(listener, "connection");
    const client = connect(socket);
    defer(() => {
      client.destroy();
    });
    client.on("error", () => undefined);
    await within("the connection", arrived);
    if (prefix.length > 0) {
      client.write(prefix);
      await nextTurn();
    }
  }
  assert.equal(await connectionCount(listener), 2);
  await within("stop()", gateway.stop());
  assert.equal(await connectionCount(listener), 0);
});

const halfHead = "GET /shields/dotfiles.git/info/refs HTTP/1.1\r\nhost: x\r\n";
const stopBound = 3000;

async function timedStop(gateway: Pick<Gateway, "stop">): Promise<number> {
  const start = performance.now();
  await within("stop()", gateway.stop());
  const took = performance.now() - start;
  assert.ok(took < stopBound, `stop() took ${String(took)} ms`);
  return took;
}

test("stop() cuts a connection that sent half of a request head", async () => {
  const { socket, gateway, listener } = await startGateway({ grace: 200 });
  const client = tlsConnect({
    path: socket,
    servername: "github.com",
    rejectUnauthorized: false,
  });
  defer(() => {
    client.destroy();
  });
  client.on("error", () => undefined);
  await within("the handshake", once(client, "secureConnect"));
  client.write(halfHead);
  await delay(50);
  await timedStop(gateway);
  assert.equal(await connectionCount(listener), 0);
});

test("stop() cuts a half-sent request head on a keep-alive connection after a completed request", async () => {
  const { socket, gateway, listener } = await startGateway({ grace: 200 });
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const { request, response } = open(socket, "get", agent);
  assert.equal((await within("the response", response)).status, 200);
  await delay(50);
  request.socket?.write(halfHead);
  await delay(50);
  await timedStop(gateway);
  assert.equal(await connectionCount(listener), 0);
});

test("stop() cuts admin connections that sent half of a request head", async () => {
  const { socket, gateway } = await startGateway({ grace: 200 });
  const admin = path.join(path.dirname(socket), "admin.sock");
  for (const head of [null, "GET /health HTTP/1.1\r\nhost: x\r\n"]) {
    const client = connect(admin);
    defer(() => {
      client.destroy();
    });
    client.on("error", () => undefined);
    await within("the connection", once(client, "connect"));
    if (head !== null) {
      client.write(head);
    }
  }
  await delay(50);
  await timedStop(gateway);
});

test("stop() cuts a half-sent request head while another request is in flight, and serves the request", async () => {
  const { socket, gateway, auth, listener } = await startGateway({
    grace: 200,
  });
  const asked = signal();
  const resume = signal();
  defer(resume.resolve);
  spyOn(auth, "token").mockImplementation(async (): Promise<Secret> => {
    asked.resolve();
    await resume.promise;
    return new Secret("ghu_secret");
  });
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const { response } = open(socket, "get", agent);
  await within("the gateway to ask for a token", asked.promise);
  const client = tlsConnect({
    path: socket,
    servername: "github.com",
    rejectUnauthorized: false,
  });
  defer(() => {
    client.destroy();
  });
  client.on("error", () => undefined);
  const cut = once(client, "close");
  await within("the handshake", once(client, "secureConnect"));
  client.write(halfHead);
  await delay(50);
  const stopping = gateway.stop();
  await within("the half head to be cut", cut);
  resume.resolve();
  assert.equal((await within("the response", response)).status, 200);
  await within("stop()", stopping);
  assert.equal(await connectionCount(listener), 0);
});

test("stop() cuts a half-sent request head pipelined behind a request that ends after the grace", async () => {
  const { socket, gateway, auth, listener } = await startGateway({
    grace: 200,
  });
  const asked = signal();
  const resume = signal();
  defer(resume.resolve);
  spyOn(auth, "token").mockImplementation(async (): Promise<Secret> => {
    asked.resolve();
    await resume.promise;
    return new Secret("ghu_secret");
  });
  const client = tlsConnect({
    path: socket,
    servername: "github.com",
    rejectUnauthorized: false,
  });
  defer(() => {
    client.destroy();
  });
  client.on("error", () => undefined);
  client.resume();
  await within("the handshake", once(client, "secureConnect"));
  client.write(
    "GET /shields/dotfiles.git/info/refs?service=git-upload-pack HTTP/1.1\r\nhost: github.com\r\n\r\n" +
      halfHead,
  );
  await within("the gateway to ask for a token", asked.promise);
  const stopping = gateway.stop();
  await delay(500);
  resume.resolve();
  await timedStop({ stop: () => stopping });
  assert.equal(await connectionCount(listener), 0);
});

const unfinishedBodies = {
  "an unfinished body": "content-length: 100\r\n\r\nabc",
  "an 'expect: 100-continue' with no body":
    "content-length: 100\r\nexpect: 100-continue\r\n\r\n",
  "an unfinished chunked body":
    "transfer-encoding: chunked\r\n\r\n3\r\nabc\r\n",
};

for (const [name, tail] of Object.entries(unfinishedBodies)) {
  test(`stop() cuts a request with ${name} at the deadline and audits it as interrupted`, async () => {
    const { socket, gateway, state, instance, listener } = await startGateway({
      grace: 100,
      deadline: 500,
      tls: false,
    });
    const audit = recordFinishes(state);
    const client = tlsConnect({
      path: socket,
      servername: "github.com",
      rejectUnauthorized: false,
    });
    defer(() => {
      client.destroy();
    });
    client.on("error", () => undefined);
    client.resume();
    await within("the handshake", once(client, "secureConnect"));
    const cut = once(client, "close");
    client.write(
      "POST /shields/dotfiles.git/git-upload-pack HTTP/1.1\r\nhost: github.com\r\n" +
        tail,
    );
    await delay(200);
    const stopping = gateway.stop();
    await timedStop({ stop: () => stopping });
    await within("the connection to be cut", cut);
    assert.equal(await connectionCount(listener), 0);
    assert.deepEqual(
      audit.calls.map(({ outcome }) => outcome),
      ["interrupted"],
    );
    assert.deepEqual(
      auditRows(state, instance).map(({ outcome }) => outcome),
      ["interrupted"],
    );
  });
}

test("stop() cuts a response that the client has stopped reading at the deadline and audits it as interrupted", async () => {
  const chunk = Buffer.alloc(1 << 20, 0x61);
  const { socket, gateway, state, instance, listener } = await startGateway({
    grace: 100,
    deadline: 500,
    tls: false,
    handler: (_request, response) => {
      response.writeHead(200, { "content-length": 64 << 20 });
      for (let sent = 0; sent < 64; sent++) {
        response.write(chunk);
      }
    },
  });
  const audit = recordFinishes(state);
  const client = tlsConnect({
    path: socket,
    servername: "github.com",
    rejectUnauthorized: false,
  });
  defer(() => {
    client.destroy();
  });
  client.on("error", () => undefined);
  await within("the handshake", once(client, "secureConnect"));
  client.pause();
  client.write(
    "GET /shields/dotfiles.git/info/refs?service=git-upload-pack HTTP/1.1\r\nhost: github.com\r\n\r\n",
  );
  await delay(300);
  await timedStop(gateway);
  assert.equal(await connectionCount(listener), 0);
  assert.deepEqual(
    audit.calls.map(({ outcome }) => outcome),
    ["interrupted"],
  );
  assert.deepEqual(
    auditRows(state, instance).map(({ outcome }) => outcome),
    ["interrupted"],
  );
});

test("stop() cuts a request that waits for a token at the deadline and audits it as interrupted", async () => {
  const { socket, gateway, state, instance, auth } = await startGateway({
    grace: 100,
    deadline: 500,
  });
  const asked = signal();
  spyOn(auth, "token").mockImplementation(() => {
    asked.resolve();
    return new Promise<Secret>(() => undefined);
  });
  const { response } = open(socket);
  const answered = Promise.allSettled([response]);
  await within("the gateway to ask for a token", asked.promise);
  await timedStop({ stop: () => gateway.stop() });
  await answered;
  assert.deepEqual(
    auditRows(state, instance).map(({ outcome }) => outcome),
    ["interrupted"],
  );
});

test("stop() cuts at the deadline a request that waits for a token after its client left and the listener closed", async () => {
  const { socket, gateway, state, instance, auth, listener } =
    await startGateway({ deadline: 500 });
  const asked = signal();
  spyOn(auth, "token").mockImplementation(() => {
    asked.resolve();
    return new Promise<Secret>(() => undefined);
  });
  // A request dispatched once stop() has begun is one that stop() is not
  // yet waiting for when the listener closes.
  const held = holdRequests(listener);
  const { request, response } = open(socket);
  const hungUp = assert.rejects(response, { message: "socket hang up" });
  await within("the request to be parsed", held.parsed);
  const stopping = gateway.stop();
  await nextTurn();
  held.deliver();
  await within("the gateway to ask for a token", asked.promise);
  const closing = once(listener, "close");
  request.destroy();
  await within("the client's request to fail", hungUp);
  await within("the listener to close", closing);
  await timedStop({ stop: () => stopping });
  assert.deepEqual(
    auditRows(state, instance).map(({ outcome }) => outcome),
    ["interrupted"],
  );
});

test("a request that finishes before the deadline is served and audited, and stop() does not wait for the deadline", async () => {
  const { socket, gateway, state, instance, auth } = await startGateway({
    grace: 100,
    deadline: 60_000,
  });
  const asked = signal();
  const resume = signal();
  defer(resume.resolve);
  spyOn(auth, "token").mockImplementation(async (): Promise<Secret> => {
    asked.resolve();
    await resume.promise;
    return new Secret("ghu_secret");
  });
  const { response } = open(socket);
  await within("the gateway to ask for a token", asked.promise);
  const stopping = gateway.stop();
  await delay(300);
  resume.resolve();
  assert.equal((await within("the response", response)).status, 200);
  await timedStop({ stop: () => stopping });
  assert.deepEqual(
    auditRows(state, instance).map(({ outcome }) => outcome),
    ["completed"],
  );
});

test("stop() leaves alone a disabled VM's server that has already closed", async () => {
  const { gateway, state, listener } = await startGateway();
  const closed = once(listener, "close");
  state.disable("lima:work", "tester");
  await gateway.refresh();
  await within("the listener to close", closed);
  await nextTurn();
  const cut = spyOn(listener, "closeAllConnections");
  await gateway.stop();
  assert.equal(cut.mock.calls.length, 0);
});

test("start() rejects only after the servers it opened have closed", async () => {
  const { gateway, created } = unstartedGateway([
    "first.sock",
    "gone/second.sock",
  ]);
  const closing = signal();
  const lingering = signal();
  defer(lingering.resolve);
  created.mockImplementationOnce(((
    ...args: Parameters<typeof https.createServer>
  ) => {
    const server = createHttpsServer(...args);
    const close = server.close.bind(server);
    server.close = (...rest: Parameters<typeof server.close>) => {
      closing.resolve();
      return close(...rest);
    };
    holdEvent(server, "close", lingering.promise);
    return server;
  }) as typeof https.createServer);
  let rejected = false;
  const started = (async () => {
    await assert.rejects(gateway.start(), { syscall: "listen" });
    rejected = true;
  })();
  await within("the first server to be closed", closing.promise);
  await nextTurn();
  await nextTurn();
  assert.equal(rejected, false);
  lingering.resolve();
  await within("start() to reject", started);
});

test("stop() cancels the periodic listener refresh", async () => {
  const intervals = mockIntervals();
  const { gateway } = await startGateway();
  const refresh = spyOn(gateway, "refresh");
  intervals.tick(60_000);
  await nextTurn();
  assert.equal(refresh.mock.calls.length, 1);
  await gateway.stop();
  intervals.tick(60_000);
  await nextTurn();
  assert.equal(refresh.mock.calls.length, 1);
});

interface ModelRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  body: Buffer;
  done: boolean;
  ended: Promise<undefined>;
  connection: number;
}

interface ModelStub {
  origin: string;
  requests: ModelRequest[];
  firstChunk: Promise<undefined>;
  connections: { id: number; closed: Promise<undefined> }[];
}

function replyOk(
  _request: IncomingMessage,
  response: ServerResponse,
  entry: ModelRequest,
): void {
  void entry.ended.then(() => {
    response
      .writeHead(200, { "content-type": "application/json" })
      .end('{"ok":true}');
  });
}

async function startModelStub(
  respond: (
    request: IncomingMessage,
    response: ServerResponse,
    entry: ModelRequest,
  ) => void = replyOk,
): Promise<ModelStub> {
  const requests: ModelRequest[] = [];
  const connections: ModelStub["connections"] = [];
  const ids = new Map<Socket, number>();
  const firstChunk = signal();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    const ended = signal();
    const entry: ModelRequest = {
      method: request.method ?? "",
      url: request.url ?? "",
      headers: request.headers,
      rawHeaders: request.rawHeaders,
      body: Buffer.alloc(0),
      done: false,
      ended: ended.promise,
      connection: ids.get(request.socket) ?? -1,
    };
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      firstChunk.resolve();
    });
    request.once("end", () => {
      entry.body = Buffer.concat(chunks);
      entry.done = true;
      ended.resolve();
    });
    requests.push(entry);
    respond(request, response, entry);
  });
  server.keepAliveTimeout = 600_000;
  server.on("connection", (socket: Socket) => {
    const closed = signal();
    const id = connections.length + 1;
    ids.set(socket, id);
    connections.push({ id, closed: closed.promise });
    socket.once("close", closed.resolve);
  });
  defer(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    requests,
    firstChunk: firstChunk.promise,
    connections,
  };
}

interface ModelReply {
  status: number;
  statusMessage: string;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  body: Buffer;
  complete: boolean;
}

function modelClient(
  socket: string,
  method: string,
  target: string,
  headers: Record<string, string | string[]> = {},
  body?: Buffer | string,
  end = true,
): {
  request: ClientRequest;
  firstData: Promise<undefined>;
  response: Promise<ModelReply>;
} {
  const request = https.request({
    socketPath: socket,
    servername: claudeName,
    rejectUnauthorized: false,
    method,
    path: target,
    agent: false,
    headers: { host: claudeName, ...headers },
  });
  defer(() => {
    request.destroy();
  });
  const firstData = signal();
  const response = new Promise<ModelReply>((resolve, reject) => {
    request.once("error", reject);
    request.once("response", (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        firstData.resolve();
      });
      incoming.once("close", () => {
        resolve({
          status: incoming.statusCode ?? 0,
          statusMessage: incoming.statusMessage ?? "",
          headers: incoming.headers,
          rawHeaders: incoming.rawHeaders,
          body: Buffer.concat(chunks),
          complete: incoming.complete,
        });
      });
    });
  });
  if (end) {
    request.end(body);
  } else if (body !== undefined) {
    request.write(body);
  }
  return { request, firstData: firstData.promise, response };
}

const claudeName = "api.anthropic.com";
const poolHeaders = { authorization: "Bearer cog" };

function claude(
  socket: string,
  method: string,
  target: string,
  headers: Record<string, string | string[]> = {},
  body?: Buffer | string,
): Promise<ModelReply> {
  return modelClient(socket, method, target, headers, body).response;
}

function digest(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const found: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) {
      found.push(rawHeaders[index + 1] ?? "");
    }
  }
  return found;
}

function statusOf(reply: string): number {
  return Number(reply.split(" ", 2)[1]);
}

function noSecrets(...shown: unknown[]): void {
  const text = shown
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join("\n");
  for (const secret of Object.values(tokens)) {
    assert.ok(!text.includes(secret), "a secret is shown");
  }
  assert.ok(!text.includes("made-up"), "a secret is shown");
}

function claudeError(reply: ModelReply): { type: string; message: string } {
  const body = JSON.parse(reply.body.toString()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).toSorted(compareCodeUnits), [
    "error",
    "request_id",
    "type",
  ]);
  assert.equal(body.type, "error");
  return body.error as { type: string; message: string };
}

function pairsOf(rawHeaders: readonly string[]): string[] {
  const lines: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    lines.push(`${rawHeaders[index] ?? ""}: ${rawHeaders[index + 1] ?? ""}`);
  }
  return lines;
}

function lastRequest(stub: ModelStub): ModelRequest {
  const last = stub.requests.at(-1);
  assert.ok(last);
  return last;
}

function tokenSeen(entry: ModelRequest): string | undefined {
  return Object.entries(tokens).find(
    ([, token]) => entry.headers.authorization === `Bearer ${token}`,
  )?.[0];
}

interface KeepAliveAgent {
  options: { keepAlive?: boolean; timeout?: number };
}

const bothAccounts = { alpha: tokens.alpha, bravo: tokens.bravo };

test("a request with the placeholder reaches the provider with the token in the Authorization line's place and spelling, and the rest of the list as sent", async () => {
  const stub = await startModelStub();
  const stderr = captureStderr();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const audit = recordFinishes(state);
  const reply = await exchange(
    socket,
    claudeName,
    "POST /v1/messages?beta=true HTTP/1.1\r\n" +
      "Host: api.anthropic.com\r\n" +
      "X-Dup: one\r\n" +
      "aUtHoRiZaTiOn: Bearer cog\r\n" +
      "x-dup: two\r\n" +
      "Anthropic-Beta: a\r\n" +
      "Cookie: session=guest\r\n" +
      "X-Forwarded-For: 198.51.100.7\r\n" +
      "Via: 1.1 guest\r\n" +
      "User-Agent: claude-cli/2.1 (external, cli)\r\n" +
      "Connection: close, TE\r\n" +
      "TE: trailers\r\n" +
      "Content-Length: 2\r\n" +
      "X-Same: 1\r\n" +
      "X-Same: 2\r\n" +
      "anthropic-beta: b\r\n\r\n{}",
  );
  assert.equal(statusOf(reply), 200);
  assert.equal(stub.requests.length, 1);
  const [seen] = stub.requests;
  assert.ok(seen);
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/v1/messages?beta=true");
  assert.deepEqual(pairsOf(seen.rawHeaders), [
    "Host: api.anthropic.com",
    "X-Dup: one",
    `aUtHoRiZaTiOn: Bearer ${accountToken}`,
    "x-dup: two",
    "Anthropic-Beta: a",
    "Cookie: session=guest",
    "X-Forwarded-For: 198.51.100.7",
    "Via: 1.1 guest",
    "User-Agent: claude-cli/2.1 (external, cli)",
    "Content-Length: 2",
    "X-Same: 1",
    "X-Same: 2",
    "anthropic-beta: b",
    "Connection: keep-alive",
  ]);
  assert.equal(seen.body.toString(), "{}");
  await within("the audit row", audit.first);
  const [row, ...others] = state.logs(instance.id);
  assert.deepEqual(others, []);
  assert.equal(row?.operation, "model.claude");
  assert.equal(row.repository, null);
  assert.deepEqual(row.refs, []);
  assert.equal(row.allowed, true);
  assert.equal(row.reason, "pool account alpha");
  assert.equal(row.outcome, "completed");
  assert.equal(row.upstreamStatus, 200);
  noSecrets(state.logs(instance.id), stderr, reply);
  assert.deepEqual(stderr, []);
});

test("a request with no Authorization goes to the provider as the client sent it, with no credential, and does not need the pool", async () => {
  const stub = await startModelStub();
  const stderr = captureStderr();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin, pool: "missing" },
  });
  const audit = recordFinishes(state);
  const reply = await exchange(
    socket,
    claudeName,
    "POST /v1/oauth/token?x=1 HTTP/1.1\r\n" +
      "Host: api.anthropic.com\r\n" +
      "X-Dup: one\r\n" +
      "Cookie: session=guest\r\n" +
      "x-dup: two\r\n" +
      "Proxy-Authorization: Basic x\r\n" +
      "X-Instance: another-vm\r\n" +
      "Content-Type: application/json\r\n" +
      "Connection: close\r\n" +
      "Content-Length: 7\r\n\r\n" +
      '{"a":1}',
  );
  assert.equal(statusOf(reply), 200);
  const [seen] = stub.requests;
  assert.ok(seen);
  assert.deepEqual(pairsOf(seen.rawHeaders), [
    "Host: api.anthropic.com",
    "X-Dup: one",
    "Cookie: session=guest",
    "x-dup: two",
    "X-Instance: another-vm",
    "Content-Type: application/json",
    "Content-Length: 7",
    "Connection: keep-alive",
  ]);
  assert.equal(seen.url, "/v1/oauth/token?x=1");
  assert.equal(seen.body.toString(), '{"a":1}');
  await within("the audit row", audit.first);
  const [row, ...others] = state.logs(instance.id);
  assert.deepEqual(others, []);
  assert.equal(row?.operation, "model.claude");
  assert.equal(row.allowed, true);
  assert.equal(row.reason, "no credential");
  assert.equal(row.outcome, "completed");
  assert.equal(row.upstreamStatus, 200);
  noSecrets(state.logs(instance.id), stderr);
});

test("targets and bodies reach the provider byte for byte on both routes", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const targets = [
    "/v1/messages",
    "/v1/messages?a={b}&c='d'|[e]^",
    '/v1/messages?a=%zz&b=%2F&c=;&d=,&e=@&f=!&g=$&h=(*)&i=~&j="<>`',
    "/v1/messages?",
    "/v1/x/",
    "//x",
    "/v1/p%2fq/%7e",
    "/v1/%252e%252e/conversations",
    "/a/.;/x",
    '/v1/{x}"<>^`|[]',
    "/v1/messages?x=/../..//",
    "/v1/%C3%BC",
    "/api/claude_cli/bootstrap",
    `/v1/x?${"q=%41&".repeat(2000)}`,
  ];
  const body = Buffer.from(
    JSON.stringify({ messages: [{ content: "x".repeat(400_000) }] }),
  );
  for (const target of targets) {
    for (const headers of [poolHeaders, {}]) {
      const reply = await claude(socket, "POST", target, headers, body);
      assert.equal(reply.status, 200, target);
    }
  }
  assert.deepEqual(
    stub.requests.map(({ url }) => url),
    targets.flatMap((target) => [target, target]),
  );
  for (const entry of stub.requests) {
    assert.equal(digest(entry.body), digest(body));
  }
  const requested = spyOn(http, "request");
  await claude(socket, "POST", targets[2] ?? "", poolHeaders, "{}");
  assert.equal(requested.mock.calls[0]?.[1]?.path, targets[2]);
});

test("a target that is not in origin form is refused, wherever the HTTP parser lets it through", async () => {
  const stub = await startModelStub();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const refused: string[] = [];
  for (const target of [
    "http://api.anthropic.com/v1/messages",
    "*",
    "api.anthropic.com:443",
    "v1/messages",
  ]) {
    const reply = await exchange(
      socket,
      claudeName,
      rawRequest("POST", target, claudeName, "content-length: 0"),
    );
    if (statusOf(reply) === 403) {
      refused.push(target);
    } else {
      assert.equal(statusOf(reply), 400, target);
    }
  }
  assert.ok(refused.length >= 1);
  assert.equal(stub.requests.length, 0);
  for (const row of state.logs(instance.id)) {
    assert.equal(row.operation, "model.claude");
    assert.equal(row.allowed, false);
  }
});

test("the upstream connection is kept alive, reused within a VM and never shared between VMs", async () => {
  const stub = await startModelStub();
  const { socket, instance, state, gateway } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const other = state.register(
    "lima:other",
    path.join(path.dirname(socket), "other.sock"),
    "tester",
  );
  await gateway.refresh();
  const otherSocket = other.socket;
  for (const [vm, headers] of [
    [socket, poolHeaders],
    [otherSocket, poolHeaders],
    [socket, {}],
    [otherSocket, {}],
    [socket, poolHeaders],
    [otherSocket, {}],
  ] as const) {
    assert.equal(
      (await claude(vm, "POST", "/v1/messages", headers, "{}")).status,
      200,
    );
  }
  const used = (n: number): number => stub.requests[n]?.connection ?? -1;
  assert.deepEqual(
    [0, 2, 4].map(used).map((id) => id === used(0)),
    [true, true, true],
  );
  assert.deepEqual(
    [1, 3, 5].map(used).map((id) => id === used(1)),
    [true, true, true],
  );
  assert.notEqual(used(0), used(1));
  assert.equal(stub.connections.length, 2);
  for (const entry of stub.requests) {
    assert.deepEqual(headerValues(entry.rawHeaders, "connection"), [
      "keep-alive",
    ]);
  }
  assert.equal(state.logs(instance.id).length, 3);
});

test("a VM's upstream agent is its own, keeps connections alive, and is destroyed with the VM's listener or the gateway", async () => {
  const stub = await startModelStub();
  const { socket, state, gateway } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const other = state.register(
    "lima:other",
    path.join(path.dirname(socket), "other.sock"),
    "tester",
  );
  await gateway.refresh();
  const requested = spyOn(http, "request");
  await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  await claude(other.socket, "POST", "/v1/messages", poolHeaders, "{}");
  await claude(socket, "POST", "/v1/messages", {}, "{}");
  const agents = requested.mock.calls.map(
    ([, options]) => (options as http.RequestOptions | undefined)?.agent,
  );
  const [first, second, third] = agents;
  assert.ok(first instanceof http.Agent);
  assert.ok(second instanceof http.Agent);
  assert.equal(first, third);
  assert.notEqual(first, second);
  assert.equal((first as unknown as KeepAliveAgent).options.keepAlive, true);
  assert.equal((second as unknown as KeepAliveAgent).options.keepAlive, true);
  assert.equal((first as unknown as KeepAliveAgent).options.timeout, 30_000);
  assert.equal((second as unknown as KeepAliveAgent).options.timeout, 30_000);
  assert.equal(stub.connections.length, 2);
  const [one, two] = stub.connections;
  assert.ok(one && two);
  state.disable("lima:work", "tester");
  await gateway.refresh();
  await within("the disabled VM's upstream connection to close", one.closed);
  assert.equal(stub.connections.length, 2);
  await gateway.stop();
  await within("the other VM's upstream connection to close", two.closed);
});

test("a VM that is removed from the active set loses its upstream connections at the next sync", async () => {
  const stub = await startModelStub();
  const { socket, state, gateway } = await startGateway({
    models: { anthropic: stub.origin },
  });
  await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  const [connection] = stub.connections;
  assert.ok(connection);
  state.disable("lima:work", "tester");
  await gateway.refresh();
  await within("the upstream connection to close", connection.closed);
  assert.equal(await accepting(socket), false);
});

for (const route of ["pool", "direct"] as const) {
  test(`a streamed response on the ${route} route reaches the client as it arrives, before the provider has sent the last event`, async () => {
    const release = signal();
    const sent: string[] = [];
    const stub = await startModelStub((_request, response, entry) => {
      void entry.ended.then(async () => {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        response.write("event: ping\ndata: {}\n\n");
        sent.push("ping");
        await release.promise;
        response.write("event: message_stop\ndata: {}\n\n");
        sent.push("message_stop");
        response.end();
      });
    });
    const { socket, instance, state } = await startGateway({
      models: { anthropic: stub.origin },
    });
    const audit = recordFinishes(state);
    const { firstData, response } = modelClient(
      socket,
      "POST",
      "/v1/messages?beta=true",
      {
        ...(route === "pool" ? poolHeaders : {}),
        accept: "text/event-stream",
      },
      '{"stream":true}',
    );
    await within("the first event", firstData);
    assert.deepEqual(sent, ["ping"]);
    await delay(50);
    assert.deepEqual(sent, ["ping"]);
    release.resolve();
    const reply = await within("the response", response);
    assert.deepEqual(sent, ["ping", "message_stop"]);
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["content-type"], "text/event-stream");
    assert.equal(reply.headers["cache-control"], "no-cache");
    assert.equal(
      reply.body.toString(),
      "event: ping\ndata: {}\n\nevent: message_stop\ndata: {}\n\n",
    );
    assert.equal(reply.complete, true);
    await within("the audit row", audit.first);
    assert.deepEqual(auditRows(state, instance), [
      { outcome: "completed", upstreamStatus: 200 },
    ]);
  });
}

for (const route of ["pool", "direct"] as const) {
  test(`the request body on the ${route} route is streamed to the provider while the client is still sending it, ${route === "pool" ? "once it has named its model" : "with no model named"}`, async () => {
    const stub = await startModelStub();
    const { socket } = await startGateway({
      models: { anthropic: stub.origin },
    });
    const first = Buffer.from(
      route === "pool"
        ? '{"model":"claude-sonnet-5-5","messages":['
        : '{"messages":[',
    );
    const rest = Buffer.alloc(2 * 1_048_576, 0x61);
    const { request, response } = modelClient(
      socket,
      "POST",
      "/v1/messages",
      {
        ...(route === "pool" ? poolHeaders : {}),
        "content-type": "application/json",
      },
      first,
      false,
    );
    await within("the first chunk at the provider", stub.firstChunk);
    const [seen] = stub.requests;
    assert.ok(seen);
    assert.equal(seen.done, false);
    request.write(rest);
    request.end("]}");
    const reply = await within("the response", response);
    assert.equal(reply.status, 200);
    const sent = Buffer.concat([first, rest, Buffer.from("]}")]);
    assert.equal(digest(seen.body), digest(sent));
    assert.equal(seen.headers["transfer-encoding"], "chunked");
  });
}

test("a pooled body that has not named its model by the deadline goes upstream with what was read, and the rest follows", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({
    models: { anthropic: stub.origin, modelReadTimeout: 50 },
  });
  const first = Buffer.from('{"messages":[');
  const { request, response } = modelClient(
    socket,
    "POST",
    "/v1/messages",
    poolHeaders,
    first,
    false,
  );
  await within("the first chunk at the provider", stub.firstChunk);
  const [seen] = stub.requests;
  assert.ok(seen);
  assert.equal(seen.done, false);
  const rest = '],"model":"claude-sonnet-5-5"}';
  request.end(rest);
  assert.equal((await within("the response", response)).status, 200);
  assert.equal(seen.body.toString(), `${first.toString()}${rest}`);
});

test("a VM that is disabled while its pooled request's body is read is refused, and no token is sent", async () => {
  const stub = await startModelStub();
  const { socket, instance, state, listener } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const arrived = signal();
  listener.once("request", arrived.resolve);
  const { request, response } = modelClient(
    socket,
    "POST",
    "/v1/messages",
    poolHeaders,
    '{"messages":[],',
    false,
  );
  await within("the request at the gateway", arrived.promise);
  state.disable("lima:work", "tester");
  request.end('"model":"claude-sonnet-5-5"}');
  const reply = await within("the refusal", response);
  assert.equal(reply.status, 403);
  assert.equal(
    claudeError(reply).message,
    "cog gateway: VM access has been revoked",
  );
  assert.equal(stub.requests.length, 0);
  const [row, ...others] = state.logs(instance.id);
  assert.deepEqual(others, []);
  assert.equal(row?.allowed, false);
  assert.equal(row.reason, "VM access has been revoked");
});

test("a pooled request goes upstream only once its body has named its model or ended", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  for (const tail of ['"model":"claude-sonnet-5-5"}', "}"]) {
    const first = Buffer.from('{"messages":[],');
    const { request, response } = modelClient(
      socket,
      "POST",
      "/v1/messages",
      poolHeaders,
      first,
      false,
    );
    const before = stub.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(stub.requests.length, before);
    request.end(tail);
    assert.equal((await within("the response", response)).status, 200);
    assert.equal(
      lastRequest(stub).body.toString(),
      `${first.toString()}${tail}`,
    );
  }
});

test("a request with no body is not given chunked framing, and a POST with none gets Content-Length: 0", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  for (const [method, headers] of [
    ["GET", ""],
    ["GET", "authorization: Bearer cog"],
    ["HEAD", ""],
    ["DELETE", "authorization: Bearer cog"],
    ["POST", ""],
    ["POST", "authorization: Bearer cog"],
    ["PUT", "authorization: Bearer cog"],
    ["PATCH", ""],
  ] as const) {
    const reply = await exchange(
      socket,
      claudeName,
      rawRequest(method, "/v1/x", claudeName, headers),
    );
    assert.equal(statusOf(reply), 200, method);
  }
  const seen = stub.requests.map((entry) => ({
    method: entry.method,
    length: headerValues(entry.rawHeaders, "content-length"),
    coding: headerValues(entry.rawHeaders, "transfer-encoding"),
    body: entry.body.length,
  }));
  assert.deepEqual(seen, [
    { method: "GET", length: [], coding: [], body: 0 },
    { method: "GET", length: [], coding: [], body: 0 },
    { method: "HEAD", length: [], coding: [], body: 0 },
    { method: "DELETE", length: [], coding: [], body: 0 },
    { method: "POST", length: ["0"], coding: [], body: 0 },
    { method: "POST", length: ["0"], coding: [], body: 0 },
    { method: "PUT", length: ["0"], coding: [], body: 0 },
    { method: "PATCH", length: ["0"], coding: [], body: 0 },
  ]);
});

test("a client's Content-Length: 0 is forwarded once, and a chunked body stays chunked upstream", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  await claude(socket, "POST", "/v1/x", { "content-length": "0" }, "");
  assert.deepEqual(
    headerValues(stub.requests[0]?.rawHeaders ?? [], "content-length"),
    ["0"],
  );
  const reply = await exchange(
    socket,
    claudeName,
    rawRequest(
      "POST",
      "/v1/x",
      claudeName,
      "transfer-encoding: chunked",
      "5\r\nhello\r\n0\r\n\r\n",
    ),
  );
  assert.equal(statusOf(reply), 200);
  const seen = stub.requests[1];
  assert.ok(seen);
  assert.equal(seen.body.toString(), "hello");
  assert.deepEqual(headerValues(seen.rawHeaders, "transfer-encoding"), [
    "chunked",
  ]);
  assert.deepEqual(headerValues(seen.rawHeaders, "content-length"), []);
});

test("an error answer reaches the client untouched, headers and duplicate values kept", async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const error = JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: "slow down" },
  });
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response
        .writeHead(429, [
          "content-type",
          "application/json",
          "Retry-After",
          "10800",
          "x-should-retry",
          "false",
          "anthropic-ratelimit-unified-status",
          "rejected",
          "anthropic-ratelimit-unified-reset",
          reset,
          "request-id",
          "req_011",
          "x-other-request-id",
          "kept",
          "X-Dup",
          "a=1",
          "x-dup",
          "b=2",
          "Connection",
          "x-hop",
          "x-hop",
          "1",
        ])
        .end(error);
    });
  });
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const audit = recordFinishes(state);
  const reply = await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal(reply.status, 429);
  assert.equal(reply.body.toString(), error);
  assert.deepEqual(
    pairsOf(reply.rawHeaders).filter(
      (line) =>
        !/^(content-length|date|connection|keep-alive|transfer-encoding):/iu.test(
          line,
        ),
    ),
    [
      "content-type: application/json",
      "Retry-After: 10800",
      "x-should-retry: false",
      "anthropic-ratelimit-unified-status: rejected",
      `anthropic-ratelimit-unified-reset: ${reset}`,
      "request-id: req_011",
      "x-other-request-id: kept",
      "X-Dup: a=1",
      "X-Dup: b=2",
    ],
  );
  assert.equal(reply.headers["x-hop"], undefined);
  await within("the audit row", audit.first);
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "completed", upstreamStatus: 429 },
  ]);
});

test("the provider's reason phrase reaches the client", async () => {
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response.writeHead(529, "Overloaded", {
        "content-type": "application/json",
      });
      response.end("{}");
    });
  });
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const reply = await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal(reply.status, 529);
  assert.equal(reply.statusMessage, "Overloaded");
});

test("a reason phrase that cannot be relayed is dropped, and the client still gets the status and the body, from the provider and from GitHub", async () => {
  const answer = (socket: Socket): void => {
    socket.on("data", () => {
      socket.write("HTTP/1.1 200 a\u{1}b\r\ncontent-length: 2\r\n\r\nok");
    });
  };
  const provider = rawUpstream(answer);
  defer(() => {
    provider.closeAllConnections();
    provider.close();
  });
  await new Promise<void>((resolve) => {
    provider.listen(0, "127.0.0.1", resolve);
  });
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const { socket } = await startGateway({
    connection: answer,
    models: { anthropic: `http://127.0.0.1:${String(address.port)}` },
  });
  for (const headers of [poolHeaders, {}]) {
    const reply = await claude(socket, "POST", "/v1/messages", headers, "{}");
    assert.equal(reply.status, 200);
    assert.equal(reply.statusMessage, "OK");
    assert.equal(reply.body.toString(), "ok");
  }
  const github = await send(socket, "GET", "/shields/dotfiles");
  assert.equal(github.status, 200);
  assert.equal(github.body, "ok");
});

test("an upstream that answers 101 Switching Protocols gets a 503 and a gateway-error row, on both routes", async () => {
  const provider = rawUpstream((socket) => {
    socket.once("data", () => {
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n",
      );
    });
  });
  defer(() => {
    provider.closeAllConnections();
    provider.close();
  });
  await new Promise<void>((resolve) => {
    provider.listen(0, "127.0.0.1", resolve);
  });
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  captureStderr();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: `http://127.0.0.1:${String(address.port)}` },
  });
  for (const headers of [poolHeaders, {}]) {
    const reply = await within(
      "the answer",
      claude(socket, "GET", "/v1/models", headers),
    );
    assert.equal(reply.status, 503);
    assert.equal(reply.headers["x-should-retry"], undefined);
  }
  assert.deepEqual(
    state.logs(instance.id).map(({ outcome }) => outcome),
    ["gateway-error", "gateway-error"],
  );
});

test("a client that pipelines body-less requests draws no EventEmitter warning from the relay", async () => {
  const stub = await startModelStub();
  const warnings: string[] = [];
  const onWarning = (warning: Error): void => {
    warnings.push(warning.message);
  };
  process.on("warning", onWarning);
  defer(() => {
    process.off("warning", onWarning);
  });
  captureStderr();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const request = (close: boolean): string =>
    `GET /v1/models HTTP/1.1\r\nHost: api.anthropic.com\r\nAuthorization: Bearer cog\r\n${close ? "Connection: close\r\n" : ""}\r\n`;
  const reply = await exchange(
    socket,
    "api.anthropic.com",
    request(false).repeat(30) + request(true),
  );
  assert.equal(reply.match(/^HTTP\/1\.1 200/gm)?.length, 31);
  assert.deepEqual(warnings, []);
});

test("a compressed answer reaches the client as the provider's bytes with its content-encoding, on both routes", async () => {
  const plain = Buffer.from('{"hello":"world"}'.repeat(200));
  const compressed = gzipSync(plain);
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response
        .writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": String(compressed.length),
        })
        .end(compressed);
    });
  });
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  for (const headers of [poolHeaders, {}]) {
    const reply = await claude(
      socket,
      "POST",
      "/v1/messages",
      { ...headers, "accept-encoding": "gzip" },
      "{}",
    );
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["content-encoding"], "gzip");
    assert.equal(reply.headers["content-length"], String(compressed.length));
    assert.equal(digest(reply.body), digest(compressed));
    assert.equal(digest(gunzipSync(reply.body)), digest(plain));
  }
  assert.equal(stub.requests[0]?.headers["accept-encoding"], "gzip");
});

test("an audit row holds the method and the path of its request, allowed or denied, and never the query", async () => {
  const stub = await startModelStub();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const reply = await claude(
    socket,
    "POST",
    "/v1/messages?beta=made-up",
    poolHeaders,
    "{}",
  );
  assert.equal(reply.status, 200);
  const fetched = await send(
    socket,
    "GET",
    "/shields/dotfiles.git/info/refs?service=git-upload-pack",
  );
  assert.equal(fetched.status, 200);
  const denied = await exchange(
    socket,
    "api.github.com",
    rawRequest(
      "DELETE",
      "/repos/octocat/Hello-World/git/refs/heads/main?key=made-up#made-up",
      "api.github.com",
    ),
  );
  assert.equal(Number(denied.split(" ", 2)[1]), 403);
  const rows = state.logs(instance.id);
  assert.deepEqual(
    rows
      .map(({ allowed, method, path }) => ({ allowed, method, path }))
      .toSorted((a, b) => compareCodeUnits(a.method ?? "", b.method ?? "")),
    [
      {
        allowed: false,
        method: "DELETE",
        path: "/repos/octocat/Hello-World/git/refs/heads/main",
      },
      {
        allowed: true,
        method: "GET",
        path: "/shields/dotfiles.git/info/refs",
      },
      { allowed: true, method: "POST", path: "/v1/messages" },
    ],
  );
  noSecrets(rows);
});

test("a client that leaves mid-stream is audited as interrupted and the upstream connection is closed, not reused", async () => {
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("event: ping\ndata: {}\n\n");
    });
  });
  const { socket, instance, state, closed } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const audit = recordFinishes(state);
  const { request, firstData } = modelClient(
    socket,
    "POST",
    "/v1/messages",
    poolHeaders,
    "{}",
  );
  await within("the first event", firstData);
  request.destroy();
  await within("the audit row", audit.first);
  const [connection] = stub.connections;
  assert.ok(connection);
  await within("the upstream connection to close", connection.closed);
  await within("the gateway's response to close", closed());
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "interrupted", upstreamStatus: 200 },
  ]);
});

test("a client that leaves mid-upload closes the upstream connection, and the next request opens another", async () => {
  const stub = await startModelStub();
  const { socket, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const audit = recordFinishes(state);
  const { request, response } = modelClient(
    socket,
    "POST",
    "/v1/messages",
    poolHeaders,
    Buffer.alloc(1000, 0x61),
    false,
  );
  await within("the first chunk at the provider", stub.firstChunk);
  request.destroy();
  await Promise.allSettled([response]);
  await within("the audit row", audit.first);
  const [connection] = stub.connections;
  assert.ok(connection);
  await within("the upstream connection to close", connection.closed);
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", {}, "{}")).status,
    200,
  );
  assert.equal(stub.connections.length, 2);
  assert.equal(stub.requests.at(-1)?.connection, 2);
});

test("a provider that fails mid-request is a 503 in the provider's error shape that the client may retry, and a gateway-error row, and nothing secret is reported", async () => {
  const stub = await startModelStub((request, _response, entry) => {
    void entry.ended.then(() => {
      request.socket.destroy();
    });
  });
  const stderr = captureStderr();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  for (const headers of [poolHeaders, {}]) {
    const reply = await claude(socket, "POST", "/v1/messages", headers, "{}");
    assert.equal(reply.status, 503);
    assert.equal(reply.headers["x-should-retry"], undefined);
    assert.equal(reply.headers["content-type"], "application/json");
    assert.deepEqual(claudeError(reply), {
      type: "api_error",
      message: "cog gateway: gateway request failed",
    });
    noSecrets(reply.body.toString());
  }
  assert.deepEqual(
    state.logs(instance.id).map(({ outcome, operation }) => ({
      outcome,
      operation,
    })),
    [
      { outcome: "gateway-error", operation: "model.claude" },
      { outcome: "gateway-error", operation: "model.claude" },
    ],
  );
  noSecrets(state.logs(instance.id), stderr);
});

test("refusals are 403s in the provider's error shape that tell the client not to retry, never 401, and carry the gateway's request id", async () => {
  const stub = await startModelStub();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const requests: [string, string, Record<string, string | string[]>][] = [
    ["POST", "/v1/messages", { ...poolHeaders, "x-api-key": "guest-key" }],
    ["POST", "/v1/messages", { "x-api-key": "guest-key" }],
    ["POST", "/v1/messages", { "X-Api-Key": "" }],
    ["POST", "/v1/messages", { authorization: "Bearer guest-token" }],
    ["POST", "/v1/messages", { authorization: "bearer cog" }],
    ["POST", "/v1/messages", { authorization: "Bearer  cog" }],
    ["POST", "/v1/messages", { authorization: "cog" }],
    ["POST", "/v1/messages", { authorization: "Basic Y29nOg==" }],
    ["POST", "/v1/messages", { authorization: ["Bearer cog", "Bearer cog"] }],
    [
      "POST",
      "/v1/messages",
      { authorization: ["Bearer guest-token", "Bearer cog"] },
    ],
  ];
  for (const [method, target, headers] of requests) {
    const reply = await claude(socket, method, target, headers, "{}");
    assert.equal(reply.status, 403, JSON.stringify(headers));
    assert.equal(reply.headers["content-type"], "application/json");
    assert.equal(reply.headers["x-should-retry"], "false");
    assert.equal(claudeError(reply).type, "permission_error");
    assert.match(claudeError(reply).message, /^cog gateway: ./);
    assert.ok(!reply.body.toString().includes("guest-key"));
    assert.ok(!reply.body.toString().includes("guest-token"));
  }
  const framing = [
    "content-length: 2\r\ncontent-length: 2",
    "content-length: 2\r\ntransfer-encoding: chunked",
  ];
  for (const extra of framing) {
    const reply = await exchange(
      socket,
      claudeName,
      rawRequest("POST", "/v1/messages", claudeName, extra, "{}"),
    );
    assert.ok([400, 403].includes(statusOf(reply)), extra);
  }
  const duplicated = await exchange(
    socket,
    claudeName,
    rawRequest(
      "POST",
      "/v1/messages",
      claudeName,
      "host: api.anthropic.com\r\ncontent-length: 2",
      "{}",
    ),
  );
  assert.ok([400, 403].includes(statusOf(duplicated)));
  assert.equal(stub.requests.length, 0);
  const rows = state.logs(instance.id);
  assert.ok(rows.length >= requests.length);
  for (const row of rows) {
    assert.equal(row.allowed, false);
    assert.equal(row.operation, "model.claude");
    assert.equal(row.repository, null);
    assert.equal(row.outcome, "denied");
  }
  const reply = await claude(socket, "POST", "/v1/messages", {
    "x-api-key": "k",
  });
  const [latest] = state.logs(instance.id);
  assert.equal(
    (JSON.parse(reply.body.toString()) as { request_id: string }).request_id,
    latest?.id,
  );
});

test("a GET or HEAD with a body is refused before anything is forwarded", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  for (const [method, headers] of [
    ["GET", "content-length: 5"],
    ["GET", "authorization: Bearer cog\r\ncontent-length: 5"],
    ["HEAD", "content-length: 5"],
    ["GET", "transfer-encoding: chunked"],
  ] as const) {
    const reply = await exchange(
      socket,
      claudeName,
      rawRequest(method, "/v1/models", claudeName, headers, "abcde"),
    );
    assert.equal(statusOf(reply), 403, `${method} ${headers}`);
  }
  assert.equal(stub.requests.length, 0);
});

test("a chunked body on a method that the client sends unframed is refused, and the same body with a Content-Length arrives as one request", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const hidden =
    "GET /v1/models HTTP/1.1\r\nHost: api.anthropic.com\r\nx-api-key: k\r\n\r\n";
  const chunked = `${hidden.length.toString(16)}\r\n${hidden}\r\n0\r\n\r\n`;
  for (const method of ["DELETE", "OPTIONS", "TRACE"]) {
    for (const credential of ["", "authorization: Bearer cog"]) {
      const reply = await exchange(
        socket,
        claudeName,
        rawRequest(
          method,
          "/v1/x",
          claudeName,
          ["transfer-encoding: chunked", credential]
            .filter(Boolean)
            .join("\r\n"),
          chunked,
        ),
      );
      assert.equal(statusOf(reply), 403, `${method} ${credential}`);
    }
  }
  assert.equal(stub.requests.length, 0);
  for (const method of ["DELETE", "OPTIONS"]) {
    const reply = await exchange(
      socket,
      claudeName,
      rawRequest(
        method,
        "/v1/x",
        claudeName,
        `content-length: ${String(hidden.length)}`,
        hidden,
      ),
    );
    assert.equal(statusOf(reply), 200, method);
  }
  assert.deepEqual(
    stub.requests.map(({ method, url, body }) => [
      method,
      url,
      body.toString(),
    ]),
    [
      ["DELETE", "/v1/x", hidden],
      ["OPTIONS", "/v1/x", hidden],
    ],
  );
});

test("the health path is answered locally, with no credential, whatever the pool's state, and audited like the GitHub one", async () => {
  captureStderr();
  for (const pool of [undefined, "missing", "unset", {}] as const) {
    const stub = await startModelStub();
    const { socket, instance, state } = await startGateway({
      models: { anthropic: stub.origin, ...(pool ? { pool } : {}) },
    });
    const audit = recordFinishes(state);
    const reply = await claude(socket, "GET", "/__cog__/health");
    assert.equal(reply.status, 200, JSON.stringify(pool));
    assert.equal(reply.body.toString(), "cog ready\n");
    assert.equal(reply.headers["content-type"], "text/plain");
    await within("the audit row", audit.first);
    assert.equal(stub.requests.length, 0);
    const [row, ...others] = state.logs(instance.id);
    assert.deepEqual(others, []);
    assert.equal(row?.operation, "public.read");
    assert.equal(row.repository, null);
    assert.equal(row.allowed, true);
    assert.equal(row.reason, "anonymous read");
    assert.equal(row.outcome, "completed");
    assert.equal(row.upstreamStatus, 200);
  }
});

test("only the exact health target is answered locally", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  assert.equal(
    (await claude(socket, "GET", "/__cog__/health?x=1")).status,
    200,
  );
  assert.equal(stub.requests[0]?.url, "/__cog__/health?x=1");
  assert.equal((await claude(socket, "POST", "/__cog__/health")).status, 200);
  assert.equal(stub.requests[1]?.method, "POST");
  assert.equal(stub.requests.length, 2);
});

test("the pool path answers the accounts' readings and holds and the account this VM would use, with no audit row and no log line", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const later = reset + 7200;
  let count = 0;
  const stub = await startModelStub((_request, response, entry) => {
    count += 1;
    const first = count === 1;
    void entry.ended.then(() => {
      response
        .writeHead(
          first ? 429 : 200,
          first
            ? [
                "content-type",
                "application/json",
                "anthropic-ratelimit-unified-status",
                "rejected",
                "anthropic-ratelimit-unified-reset",
                String(reset),
              ]
            : [
                "content-type",
                "application/json",
                "anthropic-ratelimit-unified-5h-utilization",
                "0.25",
                "anthropic-ratelimit-unified-5h-reset",
                String(reset),
                "anthropic-ratelimit-unified-7d_oi-utilization",
                "0.5",
                "anthropic-ratelimit-unified-7d_oi-reset",
                String(later),
              ],
        )
        .end("{}");
    });
  });
  const stderr = captureStderr();
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const audit = recordFinishes(state, 2);
  const post = (): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  const names = Object.keys(bothAccounts);
  const preferred = firstAccount(instance.id);
  const other = names.find((name) => name !== preferred);
  assert.equal((await post()).status, 503);
  assert.equal((await post()).status, 200);
  await within("the audit rows", audit.all);
  const rows = state.logs(instance.id).length;
  const lines = stderr.length;
  const before = Date.now();
  const reply = await claude(socket, "GET", "/__cog__/pool");
  const after = Date.now();
  assert.equal(reply.status, 200);
  assert.equal(reply.headers["content-type"], "application/json");
  assert.equal(reply.headers["cache-control"], "no-store");
  const answer = JSON.parse(reply.body.toString()) as { now: number };
  assert.ok(answer.now >= before && answer.now <= after);
  assert.deepEqual(answer, {
    state: "usable",
    now: answer.now,
    current: other,
    accounts: names.map((name) =>
      name === preferred
        ? {
            name,
            held: true,
            heldUntil: reset * 1000,
            hold: "limit",
            holdEstimated: false,
            buckets: [],
          }
        : {
            name,
            held: false,
            heldUntil: null,
            hold: null,
            holdEstimated: null,
            buckets: [
              {
                bucket: "5h",
                utilization: 0.25,
                expires: reset * 1000,
                estimated: false,
              },
              {
                bucket: "7d_oi",
                utilization: 0.5,
                expires: later * 1000,
                estimated: false,
              },
            ],
          },
    ),
  });
  assert.equal(stub.requests.length, 2);
  assert.equal(state.logs(instance.id).length, rows);
  assert.equal(stderr.length, lines);
  noSecrets(reply.body.toString());
  assert.equal((await claude(socket, "GET", "/__cog__/health")).status, 200);
  assert.equal(state.logs(instance.id).length, rows + 1);
  const future = Date.now() + 2 * 3_600_000;
  const clock = spyOn(Date, "now").mockReturnValue(future);
  const aged = await claude(socket, "GET", "/__cog__/pool");
  clock.mockRestore();
  assert.deepEqual(JSON.parse(aged.body.toString()) as unknown, {
    state: "usable",
    now: future,
    current: other,
    accounts: names.map((name) => ({
      name,
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets:
        name === preferred
          ? []
          : [
              {
                bucket: "7d_oi",
                utilization: 0.5,
                expires: later * 1000,
                estimated: false,
              },
            ],
    })),
  });
});

test("the pool path follows each VM's own order when no account is held", async () => {
  const stub = await startModelStub();
  captureStderr();
  const { socket, instance, state, gateway } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const others = Array.from({ length: 8 }, (_unused, index) =>
    state.register(
      `lima:vm${String(index)}`,
      path.join(path.dirname(socket), `vm${String(index)}.sock`),
      "tester",
    ),
  );
  await gateway.refresh();
  for (const vm of [instance, ...others]) {
    const reply = await claude(vm.socket, "GET", "/__cog__/pool");
    const answer = JSON.parse(reply.body.toString()) as { current: string };
    assert.equal(answer.current, firstAccount(vm.id), vm.name);
  }
  assert.equal(stub.requests.length, 0);
});

for (const [name, pool] of [
  ["unset", "unset"],
  ["missing", "missing"],
  ["bad", { alpha: "not a token" }],
] as const) {
  test(`the pool path answers unusable with no reason when the pool is ${name}`, async () => {
    captureStderr();
    const stub = await startModelStub();
    const { socket } = await startGateway({
      models: { anthropic: stub.origin, pool },
    });
    const before = Date.now();
    const reply = await claude(socket, "GET", "/__cog__/pool");
    const after = Date.now();
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["cache-control"], "no-store");
    const answer = JSON.parse(reply.body.toString()) as { now: number };
    assert.ok(answer.now >= before && answer.now <= after);
    assert.deepEqual(answer, {
      state: "unusable",
      now: answer.now,
      current: null,
      accounts: [],
    });
    assert.equal(stub.requests.length, 0);
  });
}

async function startedAgain(
  gateway: Gateway,
  state: State,
  auth: AppAuth,
): Promise<Gateway> {
  await gateway.stop();
  const next = new Gateway(state, auth, gateway.options);
  defer(() => next.stop());
  await next.start();
  return next;
}

async function poolAnswer(socket: string): Promise<{
  state: string;
  current: string | null;
  accounts: { name: string; hold: string | null; buckets: unknown[] }[];
}> {
  const reply = await claude(socket, "GET", "/__cog__/pool");
  assert.equal(reply.status, 200);
  const answer = JSON.parse(reply.body.toString()) as {
    now: number;
    state: string;
    current: string | null;
    accounts: { name: string; hold: string | null; buckets: unknown[] }[];
  };
  return {
    state: answer.state,
    current: answer.current,
    accounts: answer.accounts,
  };
}

function rejected(reset: number): string[] {
  return [
    "anthropic-ratelimit-unified-status",
    "rejected",
    "anthropic-ratelimit-unified-reset",
    String(reset),
  ];
}

test("a pooled 429 reports the first account to reset and saves each account's own reset", async () => {
  const early = Math.floor(Date.now() / 1000) + 3600;
  const late = early + 86_400;
  const stub = await startModelStub((_request, response, entry) => {
    const reset = stub.requests.length === 1 ? early : late;
    void entry.ended.then(() => {
      response
        .writeHead(429, [
          ...rejected(reset),
          "Anthropic-RateLimit-Unified-7d-Reset",
          String(reset),
          "Retry-After",
          "90000",
          "request-id",
          "req_limit",
        ])
        .end('{"error":{"type":"rate_limit_error"}}');
    });
  });
  const { socket, state, instance } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const audit = recordFinishes(state, 1);
  const post = (headers: Record<string, string>): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", headers, "{}");
  const first = await post(poolHeaders);
  assert.equal(first.status, 503);
  assert.equal(first.headers["retry-after"], "1");
  assert.equal(first.headers["x-should-retry"], undefined);
  assert.equal(first.headers["anthropic-ratelimit-unified-reset"], undefined);
  assert.equal(first.headers["request-id"], undefined);
  const answer = JSON.parse(first.body.toString()) as {
    type: string;
    error: { type: string; message: string };
  };
  assert.equal(answer.type, "error");
  assert.equal(answer.error.type, "api_error");
  assert.match(answer.error.message, /^cog gateway: /u);
  await within("the audit row", audit.all);
  assert.deepEqual(auditRows(state, instance), [
    { outcome: "completed", upstreamStatus: 429 },
  ]);

  const before = Math.floor(Date.now() / 1000);
  const last = await post(poolHeaders);
  const after = Math.floor(Date.now() / 1000);
  assert.equal(last.status, 429);
  assert.equal(
    last.headers["anthropic-ratelimit-unified-reset"],
    String(early),
  );
  const retry = Number(last.headers["retry-after"]);
  assert.ok(retry >= early - after && retry <= early - before);
  assert.equal(
    last.headers["anthropic-ratelimit-unified-7d-reset"],
    String(late),
  );
  assert.equal(last.headers["request-id"], "req_limit");
  assert.equal(last.body.toString(), '{"error":{"type":"rate_limit_error"}}');
  assert.deepEqual(
    state
      .poolAccounts()
      .map(({ heldUntil }) => heldUntil)
      .toSorted((a, b) => a - b),
    [early * 1000, late * 1000],
  );

  const direct = await post({});
  assert.equal(
    direct.headers["anthropic-ratelimit-unified-reset"],
    String(late),
  );
  assert.equal(direct.headers["retry-after"], "90000");
});

function weekly(bucket: string, value: string, reset: number): string[] {
  return [
    `anthropic-ratelimit-unified-${bucket}-utilization`,
    value,
    `anthropic-ratelimit-unified-${bucket}-reset`,
    String(reset),
  ];
}

test("a pooled request goes to an account by the model that its body names, and the body reaches the provider whole", async () => {
  const reset = Math.floor(Date.now() / 1000) + 86_400;
  const stub = await startModelStub((_request, response, entry) => {
    const first = stub.requests.length === 1;
    void entry.ended.then(() => {
      response
        .writeHead(200, [
          "content-type",
          "application/json",
          ...weekly("7d", "0.1", reset),
          ...(first ? weekly("7d_oi", "0.98", reset) : []),
        ])
        .end("{}");
    });
  });
  const { socket, instance } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const preferred = firstAccount(instance.id);
  const other = Object.keys(bothAccounts).find((name) => name !== preferred);
  const nested = JSON.stringify({
    messages: [{ role: "user", content: '"model":"x" '.repeat(2000) }],
    model: "claude-sonnet-5-5",
  });
  const late = JSON.stringify({
    messages: [{ role: "user", content: '"model":"x" '.repeat(100_000) }],
    model: "claude-sonnet-5-5",
  });
  for (const [body, headers, account] of [
    ['{"model":"claude-fable-5-2","messages":[]}', poolHeaders, preferred],
    ['{"model":"claude-sonnet-5-5"}', poolHeaders, other],
    ['{"model":"claude-fable-5-2","messages":[]}', poolHeaders, other],
    [nested, poolHeaders, preferred],
    [late, poolHeaders, other],
    ["{}", poolHeaders, other],
    [
      '{"model":"claude-sonnet-5-5"}',
      { ...poolHeaders, "content-encoding": "gzip" },
      other,
    ],
    [
      '{"model":"claude-sonnet-5-5"}',
      { ...poolHeaders, "anthropic-beta": "advisor-tool-2026-03-01" },
      other,
    ],
  ] as const) {
    const reply = await claude(socket, "POST", "/v1/messages", headers, body);
    assert.equal(reply.status, 200, body.slice(0, 40));
    const seen = lastRequest(stub);
    assert.equal(tokenSeen(seen), account, body.slice(0, 40));
    assert.equal(digest(seen.body), digest(Buffer.from(body)));
  }
  assert.equal(stub.requests.length, 8);
});

test("a pooled 429 by the Fable bucket holds no account, sends the Fable retry to another, and leaves the account to other models", async () => {
  const reset = Math.floor(Date.now() / 1000) + 86_400;
  const stub = await startModelStub((_request, response, entry) => {
    const first = stub.requests.length === 1;
    void entry.ended.then(() => {
      response
        .writeHead(
          first ? 429 : 200,
          first
            ? [
                ...rejected(reset),
                ...weekly("7d_oi", "1", reset),
                ...weekly("7d", "0.5", reset),
              ]
            : weekly("7d", "0.1", reset),
        )
        .end("{}");
    });
  });
  const { socket, instance, state } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const preferred = firstAccount(instance.id);
  const other = Object.keys(bothAccounts).find((name) => name !== preferred);
  const post = (model: string): Promise<ModelReply> =>
    claude(
      socket,
      "POST",
      "/v1/messages",
      poolHeaders,
      JSON.stringify({ model }),
    );
  const retried = await post("claude-fable-5-2");
  assert.equal(retried.status, 503);
  assert.equal(retried.headers["retry-after"], "1");
  assert.equal(tokenSeen(lastRequest(stub)), preferred);
  assert.equal((await post("claude-fable-5-2")).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), other);
  assert.equal((await post("claude-sonnet-5-5")).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), preferred);
  assert.deepEqual(
    state.poolAccounts().map(({ heldUntil }) => heldUntil),
    [0, 0],
  );
});

test("a pooled 429 that the provider does not call rejected reaches the client as sent and holds no account, though another is free", async () => {
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response
        .writeHead(429, [
          "content-type",
          "application/json",
          "retry-after",
          "7",
          "request-id",
          "req_busy",
        ])
        .end('{"error":{"type":"rate_limit_error"}}');
    });
  });
  const { socket } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const reply = await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal(reply.status, 429);
  assert.equal(reply.headers["retry-after"], "7");
  assert.equal(reply.headers["request-id"], "req_busy");
  assert.equal(reply.body.toString(), '{"error":{"type":"rate_limit_error"}}');
  assert.deepEqual(
    (await poolAnswer(socket)).accounts.map(({ hold }) => hold),
    [null, null],
  );
});

test("a gateway that starts again has the holds and readings that the last one saved, and the database holds no token", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  let count = 0;
  const stub = await startModelStub((_request, response, entry) => {
    count += 1;
    const first = count === 1;
    void entry.ended.then(() => {
      response
        .writeHead(
          first ? 429 : 200,
          first
            ? rejected(reset)
            : [
                "anthropic-ratelimit-unified-7d-utilization",
                "0.25",
                "anthropic-ratelimit-unified-7d-reset",
                String(reset),
              ],
        )
        .end("{}");
    });
  });
  captureStderr();
  const { root, socket, instance, state, auth, gateway } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const post = (): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  const preferred = firstAccount(instance.id);
  assert.equal((await post()).status, 503);
  assert.equal((await post()).status, 200);
  const before = await poolAnswer(socket);
  assert.deepEqual(
    before.accounts.map(({ name, hold, buckets }) => [
      name === preferred,
      hold,
      buckets.length,
    ]),
    Object.keys(bothAccounts).map((name) =>
      name === preferred ? [true, "limit", 0] : [false, null, 1],
    ),
  );
  assert.notEqual(before.current, preferred);
  await startedAgain(gateway, state, auth);
  assert.deepEqual(await poolAnswer(socket), before);
  assert.equal((await post()).status, 200);
  assert.deepEqual(stub.requests.map(tokenSeen), [
    preferred,
    before.current,
    before.current,
  ]);
  const files = readdirSync(path.join(root, "state"));
  assert.ok(files.includes("state.sqlite"));
  for (const file of files) {
    noSecrets(readFileSync(path.join(root, "state", file)).toString("latin1"));
  }
});

test("saved state is not given to a token that changed while the gateway was down, is kept while the pool is unusable, and is deleted with the last account", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response.writeHead(429, rejected(reset)).end("{}");
    });
  });
  captureStderr();
  const { root, socket, instance, state, auth, gateway, poolDirectory } =
    await startGateway({
      models: { anthropic: stub.origin, pool: bothAccounts },
    });
  const adminSocket = path.join(root, "admin.sock");
  const names = Object.keys(bothAccounts);
  const preferred = firstAccount(instance.id);
  const other = names.find((name) => name !== preferred);
  assert.ok(preferred !== undefined && other !== undefined);
  const post = (): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal((await post()).status, 503);
  assert.equal((await post()).status, 429);
  const holds = async (): Promise<(string | null)[]> =>
    (await poolAnswer(socket)).accounts.map(({ hold }) => hold);
  assert.deepEqual(await holds(), ["limit", "limit"]);
  await gateway.stop();
  writePool(poolDirectory, { [other]: "sk-ant-oat01-made-up-rotated-token" });
  const second = await startedAgain(gateway, state, auth);
  const expected = names.map((name) => (name === preferred ? "limit" : null));
  assert.deepEqual(await holds(), expected);
  assert.deepEqual(
    state.poolAccounts().map(({ name, heldUntil }) => [name, heldUntil > 0]),
    names.map((name) => [name, name === preferred]),
  );

  const stray = path.join(poolDirectory, "stray");
  writeFileSync(stray, "not a token\n", { mode: 0o600 });
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await poolAnswer(socket)).state, "unusable");
  assert.equal(state.poolAccounts().length, 2);
  await startedAgain(second, state, auth);
  assert.equal((await poolAnswer(socket)).state, "unusable");
  assert.equal(state.poolAccounts().length, 2);
  rmSync(stray);
  assert.equal(await requestSync(adminSocket), 200);
  assert.deepEqual(await holds(), expected);

  for (const name of names) {
    rmSync(path.join(poolDirectory, name));
  }
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await poolAnswer(socket)).state, "unusable");
  assert.deepEqual(state.poolAccounts(), []);
});

test("a response that outlives a reload is not saved as the state of the token that the name now holds", async () => {
  const release = signal();
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const stub = await startModelStub((_request, response) => {
    void release.promise.then(() => {
      response.writeHead(429, rejected(reset)).end("{}");
    });
  });
  captureStderr();
  const { root, socket, state, poolDirectory } = await startGateway({
    models: { anthropic: stub.origin, pool: { alpha: tokens.alpha } },
  });
  const slow = claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  await within("the request at the provider", stub.firstChunk);
  const first = state.poolAccounts();
  assert.deepEqual(
    first.map(({ name, heldUntil }) => [name, heldUntil]),
    [["alpha", 0]],
  );
  writePool(poolDirectory, { alpha: tokens.bravo });
  assert.equal(await requestSync(path.join(root, "admin.sock")), 200);
  const reloaded = state.poolAccounts();
  assert.notEqual(reloaded[0]?.fingerprint, first[0]?.fingerprint);
  release.resolve();
  assert.equal((await slow).status, 429);
  assert.deepEqual(state.poolAccounts(), reloaded);
  assert.deepEqual((await poolAnswer(socket)).accounts, [
    {
      name: "alpha",
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets: [],
    },
  ]);
});

test("a failure to save the pool's state does not fail the request, and writes one line for each change of the failure", async () => {
  const stub = await startModelStub();
  const stderr = captureStderr();
  const { socket, state } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const save = state.savePoolAccount.bind(state);
  let failure: Error | null = null;
  const saving = spyOn(state, "savePoolAccount").mockImplementation(
    (account) => {
      if (failure) {
        throw failure;
      }
      save(account);
    },
  );
  const post = async (
    headers: Record<string, string> = poolHeaders,
  ): Promise<void> => {
    const reply = await claude(socket, "POST", "/v1/messages", headers, "{}");
    assert.equal(reply.status, 200);
  };
  const lines = (): string[] =>
    stderr.filter((line) => line.includes("was not saved"));
  await post();
  await post({});
  assert.equal(saving.mock.calls.length, 1);
  assert.deepEqual(lines(), []);
  failure = new Error("the disk is full");
  await post();
  await post();
  const full =
    "cog: the state of the Claude pool was not saved: Error: the disk is full\n";
  assert.deepEqual(lines(), [full]);
  failure = new Error("the database is locked");
  await post();
  const locked =
    "cog: the state of the Claude pool was not saved: Error: the database is locked\n";
  assert.deepEqual(lines(), [full, locked]);
  failure = null;
  await post();
  failure = new Error("the database is locked");
  await post();
  assert.deepEqual(lines(), [full, locked, locked]);
  assert.equal(saving.mock.calls.length, 6);
  assert.equal(stub.requests.length, 7);
});

test("a response to a request sent before a reload made the pool unusable is still saved", async () => {
  const release = signal();
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const stub = await startModelStub((_request, response) => {
    void release.promise.then(() => {
      response.writeHead(429, rejected(reset)).end("{}");
    });
  });
  captureStderr();
  const { root, socket, state, poolDirectory } = await startGateway({
    models: { anthropic: stub.origin, pool: { alpha: tokens.alpha } },
  });
  const slow = claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  await within("the request at the provider", stub.firstChunk);
  writeFileSync(path.join(poolDirectory, "stray"), "not a token\n", {
    mode: 0o600,
  });
  assert.equal(await requestSync(path.join(root, "admin.sock")), 200);
  assert.equal((await poolAnswer(socket)).state, "unusable");
  release.resolve();
  assert.equal((await slow).status, 429);
  assert.deepEqual(
    state.poolAccounts().map(({ name, heldUntil }) => [name, heldUntil > 0]),
    [["alpha", true]],
  );
});

test("a failure to rewrite the pool's saved state at a reload answers 503, and the listeners are still refreshed", async () => {
  const stderr = captureStderr();
  const { root, socket, state, poolDirectory } = await startGateway({
    models: {},
  });
  const added = path.join(path.dirname(socket), "added.sock");
  state.register("lima:added", added, "tester");
  writePool(poolDirectory, { bravo: tokens.bravo });
  spyOn(state, "replacePoolAccounts").mockImplementation(() => {
    throw new Error("the disk is full");
  });
  assert.equal(await requestSync(path.join(root, "admin.sock")), 503);
  assert.ok(
    stderr.includes("cog: listener sync failed: Error: the disk is full\n"),
  );
  assert.equal(await accepting(added), true);
  assert.deepEqual(
    (await poolAnswer(socket)).accounts.map(({ name }) => name),
    ["alpha", "bravo"],
  );
});

test("a failure to read the pool's saved state at a reload answers 503, the pool of the directory is in use all the same, and the next reload rewrites the rows", async () => {
  const stderr = captureStderr();
  const { root, socket, state, poolDirectory } = await startGateway({
    models: {},
  });
  const adminSocket = path.join(root, "admin.sock");
  const added = path.join(path.dirname(socket), "added.sock");
  state.register("lima:added", added, "tester");
  writePool(poolDirectory, { bravo: tokens.bravo });
  rmSync(path.join(poolDirectory, "alpha"));
  const reading = spyOn(state, "poolAccounts").mockImplementation(() => {
    throw new Error("the database is damaged");
  });
  const rewriting = spyOn(state, "replacePoolAccounts");
  assert.equal(await requestSync(adminSocket), 503);
  assert.ok(
    stderr.includes(
      "cog: listener sync failed: Error: the database is damaged\n",
    ),
  );
  assert.equal(rewriting.mock.calls.length, 0);
  assert.equal(await accepting(added), true);
  assert.deepEqual(
    (await poolAnswer(socket)).accounts.map(({ name }) => name),
    ["bravo"],
  );
  reading.mockRestore();
  assert.deepEqual(
    state.poolAccounts().map(({ name }) => name),
    ["alpha"],
  );
  assert.equal(await requestSync(adminSocket), 200);
  assert.deepEqual(
    state.poolAccounts().map(({ name }) => name),
    ["bravo"],
  );
});

test("a gateway that cannot read the pool's saved state does not start", async () => {
  captureStderr();
  const { state, auth, gateway } = await startGateway({ models: {} });
  await gateway.stop();
  spyOn(state, "poolAccounts").mockImplementation(() => {
    throw new Error("the database is damaged");
  });
  const next = new Gateway(state, auth, gateway.options);
  defer(() => next.stop());
  await assert.rejects(next.start(), /the database is damaged/u);
});

test("a sync whose pool state and listener refresh both fail reports both failures", async () => {
  const stderr = captureStderr();
  const { root, state, gateway } = await startGateway({ models: {} });
  spyOn(state, "replacePoolAccounts").mockImplementation(() => {
    throw new Error("the disk is full");
  });
  spyOn(gateway, "refresh").mockRejectedValue(new Error("no listener"));
  assert.equal(await requestSync(path.join(root, "admin.sock")), 503);
  assert.ok(
    stderr.includes(
      "cog: listener sync failed: AggregateError: Error: the disk is full; Error: no listener\n",
    ),
  );
});

test("only the exact pool target is answered locally, and Fireworks does not serve it", async () => {
  captureStderr();
  const stub = await startModelStub();
  const provider = await startModelStub();
  const { socket } = await startGateway({
    models: {
      anthropic: stub.origin,
      fireworks: provider.origin,
      pool: { alpha: tokens.alpha },
    },
  });
  for (const [method, target] of [
    ["GET", "/__cog__/pool?x=1"],
    ["POST", "/__cog__/pool"],
    ["HEAD", "/__cog__/pool"],
  ] as const) {
    await claude(socket, method, target);
  }
  assert.deepEqual(
    stub.requests.map(({ method, url }) => [method, url]),
    [
      ["GET", "/__cog__/pool?x=1"],
      ["POST", "/__cog__/pool"],
      ["HEAD", "/__cog__/pool"],
    ],
  );
  await fireworks(socket, "GET", "/__cog__/pool");
  assert.deepEqual(
    provider.requests.map(({ method, url }) => [method, url]),
    [["GET", "/__cog__/pool"]],
  );
});

test("the pool path refuses a GET with a body, as every other path does", async () => {
  captureStderr();
  const stub = await startModelStub();
  const { socket } = await startGateway({
    models: { anthropic: stub.origin, pool: { alpha: tokens.alpha } },
  });
  for (const headers of ["content-length: 5", "transfer-encoding: chunked"]) {
    const reply = await exchange(
      socket,
      claudeName,
      rawRequest("GET", "/__cog__/pool", claudeName, headers, "abcde"),
    );
    assert.equal(statusOf(reply), 403, headers);
    assert.ok(!reply.includes("accounts"), headers);
  }
  assert.equal(stub.requests.length, 0);
});

test("a disabled VM is refused the pool path", async () => {
  captureStderr();
  const stub = await startModelStub();
  const { socket, state } = await startGateway({
    models: { anthropic: stub.origin, pool: { alpha: tokens.alpha } },
  });
  const byId = state.byId.bind(state);
  const refusal = spyOn(state, "byId").mockImplementation((id: string) => {
    const found = byId(id);
    return found && { ...found, disabled: true };
  });
  const reply = await claude(socket, "GET", "/__cog__/pool");
  refusal.mockRestore();
  assert.equal(reply.status, 403);
  assert.match(reply.body.toString(), /VM access has been revoked/);
  assert.ok(!reply.body.toString().includes("accounts"));
});

const unusablePools: [string, PoolSpec | "empty" | "invalid", string | null][] =
  [
    ["no pool setting", "unset", null],
    ["a pool directory that does not exist", "missing", null],
    ["a pool directory with no account", "empty", null],
    [
      "an account file that is not a token",
      "invalid",
      "account alpha must hold a token that starts with sk-ant-oat",
    ],
  ];

for (const [name, mode, reason] of unusablePools) {
  test(`with ${name} the pool route answers 503, while direct requests, health and GitHub are unaffected`, async () => {
    const stub = await startModelStub();
    const stderr = captureStderr();
    const pool: PoolSpec =
      mode === "empty"
        ? {}
        : mode === "invalid"
          ? { alpha: "sk-wrong-made-up-alpha-token" }
          : mode;
    const { socket, instance, state, incoming } = await startGateway({
      models: { anthropic: stub.origin, pool },
    });
    const refused = await claude(
      socket,
      "POST",
      "/v1/messages",
      poolHeaders,
      "{}",
    );
    assert.equal(refused.status, 503);
    assert.equal(refused.headers["content-type"], "application/json");
    assert.equal(refused.headers["x-should-retry"], "false");
    assert.deepEqual(claudeError(refused), {
      type: "api_error",
      message:
        mode === "unset" || mode === "missing" || mode === "empty"
          ? "cog gateway: the Claude pool is not configured"
          : "cog gateway: the Claude pool is not usable",
    });
    const [row, ...others] = state.logs(instance.id);
    assert.deepEqual(others, []);
    assert.equal(row?.operation, "model.claude");
    assert.equal(row.allowed, false);
    assert.equal(row.outcome, "denied");
    assert.equal(stub.requests.length, 0);
    assert.equal(
      (await claude(socket, "POST", "/v1/messages", {}, "{}")).status,
      200,
    );
    assert.equal(stub.requests.length, 1);
    assert.equal((await claude(socket, "GET", "/__cog__/health")).status, 200);
    assert.equal((await send(socket, "GET", "/shields/dotfiles")).status, 200);
    assert.equal(incoming.length, 1);
    assert.deepEqual(
      stderr,
      reason === null ? [] : [`cog: Claude pool unavailable: ${reason}\n`],
    );
    noSecrets(state.logs(instance.id), stderr, refused.body.toString());
  });
}

test("the pool directory is read again when /sync is requested and not for each request, an account added or removed is seen, and the stderr line is written once per changed reason", async () => {
  const stub = await startModelStub();
  const stderr = captureStderr();
  const { root, poolDirectory, socket, state, instance } = await startGateway({
    models: { anthropic: stub.origin, pool: { alpha: tokens.alpha } },
  });
  const adminSocket = path.join(root, "admin.sock");
  const post = async (): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal((await post()).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), "alpha");
  const rank = (name: string): string =>
    createHash("sha256").update(`${instance.id}\0${name}`).digest("hex");
  let ahead = "ahead";
  for (let n = 0; compareCodeUnits(rank(ahead), rank("alpha")) > 0; n += 1) {
    ahead = `ahead-${String(n)}`;
  }
  writeFileSync(path.join(poolDirectory, ahead), tokens.bravo, { mode: 0o600 });
  assert.equal((await post()).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), "alpha");
  rmSync(path.join(poolDirectory, ahead));
  writeFileSync(path.join(poolDirectory, "bravo"), tokens.bravo, {
    mode: 0o600,
  });
  assert.equal((await post()).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), "alpha");
  rmSync(path.join(poolDirectory, "alpha"));
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), "bravo");
  assert.deepEqual(stderr, []);
  chmodSync(path.join(poolDirectory, "bravo"), 0o640);
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 503);
  assert.equal(await requestSync(adminSocket), 200);
  const open =
    "cog: Claude pool unavailable: account bravo is accessible to group or other\n";
  assert.deepEqual(stderr, [open]);
  chmodSync(path.join(poolDirectory, "bravo"), 0o600);
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 200);
  assert.deepEqual(stderr, [open]);
  rmSync(path.join(poolDirectory, "bravo"));
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 503);
  rmSync(poolDirectory, { recursive: true });
  assert.equal(await requestSync(adminSocket), 200);
  assert.deepEqual(stderr, [open]);
  writePool(poolDirectory, { bravo: tokens.bravo });
  chmodSync(path.join(poolDirectory, "bravo"), 0o640);
  assert.equal(await requestSync(adminSocket), 200);
  assert.deepEqual(stderr, [open, open]);
  noSecrets(stderr, state.logs(instance.id));
});

test("one bad entry disables the whole pool, and nothing of the file reaches stderr, the audit or the client", async () => {
  const stub = await startModelStub();
  const stderr = captureStderr();
  const { socket, instance, state } = await startGateway({
    models: {
      anthropic: stub.origin,
      pool: {
        alpha: tokens.alpha,
        bravo: `${tokens.bravo}\nsecond-made-up-line`,
      },
    },
  });
  const reply = await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal(reply.status, 503);
  assert.equal(stub.requests.length, 0);
  assert.deepEqual(stderr, [
    "cog: Claude pool unavailable: account bravo must hold one token of visible ASCII characters\n",
  ]);
  noSecrets(state.logs(instance.id), stderr, reply.body.toString());
});

test("the account a VM uses changes after a response that reports utilization of 1, and after a rejected 429, which the client gets as a 503 to retry", async () => {
  for (const kind of ["utilization", "rejected"] as const) {
    const stub = await startModelStub((_request, response, entry) => {
      void entry.ended.then(() => {
        const first = stub.requests.length === 1;
        const reset = String(Math.floor(Date.now() / 1000) + 3600);
        if (first && kind === "utilization") {
          response
            .writeHead(200, {
              "anthropic-ratelimit-unified-5h-utilization": "1",
              "anthropic-ratelimit-unified-5h-reset": reset,
            })
            .end("{}");
        } else if (first) {
          response
            .writeHead(429, {
              "anthropic-ratelimit-unified-status": "rejected",
              "anthropic-ratelimit-unified-reset": reset,
            })
            .end("{}");
        } else {
          response.writeHead(200).end("{}");
        }
      });
    });
    const { socket } = await startGateway({
      models: { anthropic: stub.origin, pool: bothAccounts },
    });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      statuses.push(
        (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}"))
          .status,
      );
    }
    assert.deepEqual(statuses, [
      kind === "utilization" ? 200 : 503,
      200,
      200,
      200,
    ]);
    const used = stub.requests.map(tokenSeen);
    assert.notEqual(used[0], undefined);
    assert.notEqual(used[1], used[0], kind);
    assert.deepEqual(used.slice(1), [used[1], used[1], used[1]], kind);
  }
});

test("a response to a request sent before an account was held does not release the hold", async () => {
  const release = signal();
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const stub = await startModelStub((request, response, entry) => {
    if (entry.url === "/slow") {
      void release.promise.then(() => {
        response.writeHead(200).end("{}");
      });
    } else if (entry.url === "/limit") {
      void entry.ended.then(() => {
        response
          .writeHead(429, {
            "anthropic-ratelimit-unified-status": "rejected",
            "anthropic-ratelimit-unified-reset": reset,
          })
          .end("{}");
      });
    } else {
      replyOk(request, response, entry);
    }
  });
  const { socket } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const slow = claude(socket, "POST", "/slow", poolHeaders, "{}");
  await within("the first request at the provider", stub.firstChunk);
  await delay(20);
  assert.equal(
    (await claude(socket, "POST", "/limit", poolHeaders, "{}")).status,
    503,
  );
  release.resolve();
  assert.equal((await slow).status, 200);
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  const used = stub.requests.map(tokenSeen);
  assert.equal(used[1], used[0]);
  assert.notEqual(used[2], used[0]);
});

function firstAccount(instanceId: string): string | undefined {
  const rank = (name: string): string =>
    createHash("sha256").update(`${instanceId}\0${name}`).digest("hex");
  return Object.keys(bothAccounts).toSorted((a, b) =>
    compareCodeUnits(rank(a), rank(b)),
  )[0];
}

test("a VM stays on its account while the account has quota, and each VM keeps its own order", async () => {
  const stub = await startModelStub();
  const { socket, instance, state, gateway } = await startGateway({
    models: { anthropic: stub.origin, pool: bothAccounts },
  });
  const others = Array.from({ length: 8 }, (_unused, index) =>
    state.register(
      `lima:vm${String(index)}`,
      path.join(path.dirname(socket), `vm${String(index)}.sock`),
      "tester",
    ),
  );
  await gateway.refresh();
  for (const vm of [instance, ...others]) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await claude(vm.socket, "POST", "/v1/messages", poolHeaders, "{}");
    }
    const first = firstAccount(vm.id);
    assert.deepEqual(stub.requests.slice(-3).map(tokenSeen), [
      first,
      first,
      first,
    ]);
  }
});

test("a stale kept-alive connection is retried once on a fresh one for a request with no body, and a request with a body is not replayed", async () => {
  let reused = 0;
  const stub = await startModelStub((request, response, entry) => {
    if (
      entry.connection === 1 &&
      stub.requests.filter((other) => other.connection === 1).length > 1
    ) {
      reused += 1;
      request.socket.destroy();
      return;
    }
    replyOk(request, response, entry);
  });
  const { socket } = await startGateway({
    models: { anthropic: stub.origin },
  });
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  const retried = await claude(socket, "GET", "/v1/models", poolHeaders);
  assert.equal(retried.status, 200);
  assert.equal(reused, 1);
  assert.deepEqual(
    stub.requests.map(({ method, connection }) => [method, connection]),
    [
      ["POST", 1],
      ["GET", 1],
      ["GET", 2],
    ],
  );
  const seen = stub.requests[2];
  assert.ok(seen);
  assert.deepEqual(headerValues(seen.rawHeaders, "authorization"), [
    `Bearer ${accountToken}`,
  ]);
  const second = await claude(
    socket,
    "POST",
    "/v1/messages",
    poolHeaders,
    "{}",
  );
  assert.equal(second.status, 200);
  assert.equal(stub.requests.at(-1)?.connection, 2);
  const third = await startModelStub((request, response, entry) => {
    if (
      third.requests.filter((other) => other.connection === 1).length > 1 &&
      entry.connection === 1
    ) {
      request.socket.destroy();
      return;
    }
    replyOk(request, response, entry);
  });
  captureStderr();
  const other = await startGateway({ models: { anthropic: third.origin } });
  assert.equal(
    (await claude(other.socket, "POST", "/v1/messages", poolHeaders, "{}"))
      .status,
    200,
  );
  const failed = await claude(
    other.socket,
    "POST",
    "/v1/messages",
    poolHeaders,
    '{"a":1}',
  );
  assert.equal(failed.status, 503);
  assert.equal(third.requests.length, 2);
  assert.equal(claudeError(failed).type, "api_error");
});

test("a body-less request that is not safe is not sent again after a reset on a reused connection", async () => {
  const stub = await startModelStub((request, response, entry) => {
    if (entry.url === "/reset") {
      request.socket.destroy();
      return;
    }
    replyOk(request, response, entry);
  });
  captureStderr();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
    assert.equal(
      (await claude(socket, "GET", "/v1/models", poolHeaders)).status,
      200,
    );
    const before = stub.requests.length;
    const reply = await claude(socket, method, "/reset", poolHeaders);
    assert.equal(reply.status, 503, method);
    assert.equal(stub.requests.length, before + 1, method);
  }
});

test("a request whose guest left is not sent again after the reset that its own abort causes on a reused connection", async () => {
  const slowArrived = signal();
  const stub = await startModelStub((request, response, entry) => {
    if (entry.url === "/slow") {
      slowArrived.resolve();
      return;
    }
    replyOk(request, response, entry);
  });
  captureStderr();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  const { request, response } = modelClient(
    socket,
    "GET",
    "/slow",
    poolHeaders,
  );
  const answered = (async (): Promise<void> => {
    try {
      await response;
    } catch {
      return;
    }
  })();
  await within("the slow request at the provider", slowArrived.promise);
  request.destroy();
  await within("the client's request to end", answered);
  await delay(500);
  assert.equal(stub.requests.filter(({ url }) => url === "/slow").length, 1);
});

test("a request with no body is sent again once after a reset on a reused connection, and not after a reset on the fresh one", async () => {
  const stub = await startModelStub((request, response, entry) => {
    if (stub.requests.length === 1) {
      replyOk(request, response, entry);
      return;
    }
    request.socket.destroy();
  });
  captureStderr();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  assert.equal(
    (await claude(socket, "GET", "/v1/models", poolHeaders)).status,
    200,
  );
  assert.equal(
    (await claude(socket, "GET", "/v1/models", poolHeaders)).status,
    503,
  );
  assert.equal(stub.requests.length, 3);
});

test("a request with no body is sent again after the provider reset an idle connection whose reset the gateway has not yet read", async () => {
  const peers: Socket[] = [];
  const stub = await startModelStub((request, response, entry) => {
    peers.push(request.socket);
    replyOk(request, response, entry);
  });
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  // The reset must be in the kernel, and unread by the event loop, when the
  // agent picks the idle connection, so it is sent from inside request().
  const forward = http.request;
  const requested = spyOn(http, "request").mockImplementation(((
    ...args: Parameters<typeof http.request>
  ) => {
    requested.mockImplementation(forward);
    for (const peer of peers) {
      peer.resetAndDestroy();
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    return forward(...args);
  }) as typeof http.request);
  assert.equal(
    (await claude(socket, "GET", "/v1/models", poolHeaders)).status,
    200,
  );
  assert.deepEqual(
    stub.requests.map(({ method, connection }) => [method, connection]),
    [
      ["POST", 1],
      ["GET", 2],
    ],
  );
});

test("a request with no body is sent again until a fresh connection carries it when every idle connection has gone stale", async () => {
  const waiting: (() => void)[] = [];
  let stale = false;
  const stub = await startModelStub((request, response, entry) => {
    if (stale && entry.connection <= 2) {
      request.socket.destroy();
      return;
    }
    if (!stale) {
      waiting.push(() => {
        replyOk(request, response, entry);
      });
      if (waiting.length === 2) {
        for (const release of waiting) {
          release();
        }
      }
      return;
    }
    replyOk(request, response, entry);
  });
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const warm = await Promise.all([
    claude(socket, "GET", "/v1/models", poolHeaders),
    claude(socket, "GET", "/v1/models", poolHeaders),
  ]);
  assert.deepEqual(
    warm.map(({ status }) => status),
    [200, 200],
  );
  assert.equal(stub.connections.length, 2);
  stale = true;
  assert.equal(
    (await claude(socket, "GET", "/v1/models", poolHeaders)).status,
    200,
  );
  assert.deepEqual(
    stub.requests
      .slice(2)
      .map(({ connection }) => connection)
      .toSorted((a, b) => a - b),
    [1, 2, 3],
  );
});

test("a GitHub request with a body is not sent again after a reset on a reused connection", async () => {
  const connections: (number | undefined)[] = [];
  const { socket } = await startGateway({
    handler: (request, response) => {
      connections.push(request.socket.remotePort);
      const first = connections.length === 1;
      request.resume();
      request.once("end", () => {
        if (first) {
          response.writeHead(200).end("ok");
        } else {
          request.socket.destroy();
        }
      });
    },
  });
  captureStderr();
  const negotiation = Buffer.concat([
    packet(`want ${"1".repeat(40)}\n`),
    Buffer.from("0000"),
  ]);
  const target = "/shields/dotfiles.git/git-upload-pack";
  assert.equal((await send(socket, "POST", target, negotiation)).status, 200);
  const failed = await within(
    "the answer to the second request",
    send(socket, "POST", target, negotiation),
  );
  assert.equal(failed.status, 503);
  assert.equal(connections.length, 2);
  assert.equal(connections[1], connections[0]);
});

test("a response that has begun is not sent again when the provider resets the reused connection in its body", async () => {
  let requests = 0;
  const failures: Error[] = [];
  const provider = rawUpstream((socket) => {
    socket.on("error", (error) => {
      failures.push(error);
    });
    socket.on("data", () => {
      requests += 1;
      if (requests === 1) {
        socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}");
        return;
      }
      socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\npartial-");
      setTimeout(() => {
        socket.resetAndDestroy();
      }, 50);
    });
  });
  defer(() => {
    provider.closeAllConnections();
    provider.close();
  });
  await new Promise<void>((resolve) => {
    provider.listen(0, "127.0.0.1", resolve);
  });
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  captureStderr();
  const { socket } = await startGateway({
    models: { anthropic: `http://127.0.0.1:${String(address.port)}` },
  });
  assert.equal(
    (await claude(socket, "GET", "/v1/models", poolHeaders)).status,
    200,
  );
  const cut = await within(
    "the cut response",
    claude(socket, "GET", "/v1/models", poolHeaders),
  );
  assert.equal(cut.status, 200);
  assert.equal(cut.complete, false);
  assert.equal(cut.body.toString(), "partial-");
  await new Promise((resolve) => {
    setTimeout(resolve, 200);
  });
  assert.equal(requests, 2);
});

test("a disabled VM is refused on both routes and on health, and its socket no longer answers", async () => {
  const stub = await startModelStub();
  const { socket, instance, state, gateway } = await startGateway({
    models: { anthropic: stub.origin },
  });
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  const byId = state.byId.bind(state);
  const refusal = spyOn(state, "byId").mockImplementation((id: string) => {
    const found = byId(id);
    return found && { ...found, disabled: true };
  });
  const refused = [
    await claude(socket, "POST", "/v1/messages", poolHeaders, "{}"),
    await claude(socket, "POST", "/v1/messages", {}, "{}"),
    await claude(socket, "GET", "/__cog__/health"),
  ];
  refusal.mockRestore();
  for (const reply of refused) {
    assert.equal(reply.status, 403);
    assert.equal(reply.headers["x-should-retry"], "false");
    assert.match(reply.body.toString(), /VM access has been revoked/);
  }
  assert.equal(stub.requests.length, 1);
  assert.deepEqual(
    state
      .logs(instance.id)
      .filter(({ allowed }) => !allowed)
      .map(({ operation }) => operation),
    ["model.claude", "model.claude", "model.claude"],
  );
  state.disable("lima:work", "tester");
  await gateway.refresh();
  assert.equal(await accepting(socket), false);
});

test("model requests use a 600 s upstream idle timeout on both routes, and GitHub requests keep 60 s", async () => {
  const stub = await startModelStub();
  const { socket, origin } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const requested = spyOn(http, "request");
  assert.equal((await send(socket, "GET", "/shields/dotfiles")).status, 200);
  await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  await claude(socket, "POST", "/v1/messages", {}, "{}");
  const timeouts = requested.mock.calls.map(([target, options]) => [
    String(target instanceof URL ? target.origin : target),
    (options as http.RequestOptions | undefined)?.timeout,
  ]);
  assert.deepEqual(timeouts, [
    [origin, 60_000],
    [stub.origin, 600_000],
    [stub.origin, 600_000],
  ]);
});

test("an upstream setting with a path, credentials, a query or a fragment is refused, and the request fails closed", async () => {
  const stub = await startModelStub();
  for (const bad of [
    `${stub.origin}/v1`,
    `${stub.origin}?x=1`,
    `${stub.origin}#x`,
    `http://user:pass@${new URL(stub.origin).host}`,
    "ftp://127.0.0.1:1",
  ]) {
    captureStderr();
    const { socket, state, instance } = await startGateway({
      models: { anthropic: bad },
    });
    assert.equal(
      (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
      503,
      bad,
    );
    assert.equal(
      (await claude(socket, "POST", "/v1/messages", {}, "{}")).status,
      503,
      bad,
    );
    assert.equal(
      state.logs(instance.id).every((row) => row.outcome === "gateway-error"),
      true,
    );
  }
  assert.equal(stub.requests.length, 0);
});

test("a TLS upstream is reached with its own keep-alive agent per VM", async () => {
  const seen: { socket: number; host: string | undefined }[] = [];
  const sockets = new Map<unknown, number>();
  const upstream = https.createServer(
    { cert: readFileSync(certificate), key: readFileSync(key) },
    (request, response) => {
      if (!sockets.has(request.socket)) {
        sockets.set(request.socket, sockets.size + 1);
      }
      seen.push({
        socket: sockets.get(request.socket) ?? 0,
        host: request.headers.host,
      });
      request.resume();
      response.writeHead(200, { "content-length": "2" }).end("ok");
    },
  );
  await new Promise<void>((resolve) => {
    upstream.listen(0, "127.0.0.1", resolve);
  });
  defer(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => {
      upstream.close(() => {
        resolve();
      });
    });
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const NativeAgent = https.Agent;
  const mutable = https as { Agent: unknown };
  mutable.Agent = class extends NativeAgent {
    constructor(options?: https.AgentOptions) {
      super({
        ...options,
        ca: readFileSync(certificate),
        checkServerIdentity: () => {
          return;
        },
      });
    }
  };
  defer(() => {
    mutable.Agent = NativeAgent;
  });
  const { socket, state, gateway } = await startGateway({
    models: { anthropic: `https://127.0.0.1:${String(address.port)}` },
  });
  const other = state.register(
    "lima:other",
    path.join(path.dirname(socket), "other.sock"),
    "tester",
  );
  await gateway.refresh();
  for (const vm of [socket, other.socket, socket, other.socket]) {
    assert.equal(
      (await claude(vm, "POST", "/v1/messages", poolHeaders, "{}")).status,
      200,
    );
  }
  assert.deepEqual(
    seen.map((entry) => entry.socket),
    [1, 2, 1, 2],
  );
  assert.equal(seen[0]?.host, claudeName);
});

test("a hold survives a reload that finds the pool unusable in between", async () => {
  let rejectNext = true;
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const stub = await startModelStub((request, response, entry) => {
    if (rejectNext) {
      rejectNext = false;
      void entry.ended.then(() => {
        response
          .writeHead(429, [
            "content-type",
            "application/json",
            "anthropic-ratelimit-unified-status",
            "rejected",
            "anthropic-ratelimit-unified-reset",
            reset,
          ])
          .end("{}");
      });
      return;
    }
    replyOk(request, response, entry);
  });
  captureStderr();
  const { root, poolDirectory, socket } = await startGateway({
    models: {
      anthropic: stub.origin,
      pool: { alpha: tokens.alpha, bravo: tokens.bravo },
    },
  });
  const adminSocket = path.join(root, "admin.sock");
  const post = async (): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal((await post()).status, 503);
  const first = tokenSeen(lastRequest(stub));
  assert.equal((await post()).status, 200);
  const second = tokenSeen(lastRequest(stub));
  assert.notEqual(second, first);
  chmodSync(path.join(poolDirectory, "alpha"), 0o644);
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 503);
  chmodSync(path.join(poolDirectory, "alpha"), 0o600);
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), second);
});

test("a hold is forgotten once every account is removed, with the tokens it belonged to", async () => {
  let rejectNext = true;
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const stub = await startModelStub((request, response, entry) => {
    if (rejectNext) {
      rejectNext = false;
      void entry.ended.then(() => {
        response
          .writeHead(429, [
            "content-type",
            "application/json",
            "anthropic-ratelimit-unified-status",
            "rejected",
            "anthropic-ratelimit-unified-reset",
            reset,
          ])
          .end("{}");
      });
      return;
    }
    replyOk(request, response, entry);
  });
  captureStderr();
  const pool = { alpha: tokens.alpha, bravo: tokens.bravo };
  const { root, poolDirectory, socket } = await startGateway({
    models: { anthropic: stub.origin, pool },
  });
  const adminSocket = path.join(root, "admin.sock");
  const post = async (): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal((await post()).status, 503);
  const first = tokenSeen(lastRequest(stub));
  assert.equal((await post()).status, 200);
  assert.notEqual(tokenSeen(lastRequest(stub)), first);
  rmSync(path.join(poolDirectory, "alpha"));
  rmSync(path.join(poolDirectory, "bravo"));
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 503);
  writePool(poolDirectory, pool);
  assert.equal(await requestSync(adminSocket), 200);
  assert.equal((await post()).status, 200);
  assert.equal(tokenSeen(lastRequest(stub)), first);
});

test("response headers reach the client before the first body byte", async () => {
  const release = signal();
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(async () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.flushHeaders();
      await release.promise;
      response.end("data: 1\n\n");
    });
  });
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const client = modelClient(socket, "POST", "/v1/messages", poolHeaders, "{}");
  const head = Promise.withResolvers<number>();
  client.request.once("response", (incoming) => {
    head.resolve(incoming.statusCode ?? 0);
  });
  assert.equal(await within("the response head", head.promise), 200);
  release.resolve();
  assert.equal((await client.response).body.toString(), "data: 1\n\n");
});

test("a reset on a fresh connection is not retried", async () => {
  const stub = await startModelStub((request) => {
    request.socket.destroy();
  });
  captureStderr();
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const reply = await claude(socket, "GET", "/v1/models", poolHeaders);
  assert.equal(reply.status, 503);
  assert.equal(stub.requests.length, 1);
});

test("an upstream request that times out is destroyed and the client gets 503", async () => {
  const stub = await startModelStub(() => {
    return;
  });
  captureStderr();
  const requested = spyOn(http, "request");
  const { socket } = await startGateway({ models: { anthropic: stub.origin } });
  const pending = claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  await within("the upstream request", stub.firstChunk);
  const upstream = requested.mock.results.at(-1)?.value as http.ClientRequest;
  upstream.emit("timeout");
  assert.equal((await within("the answer", pending)).status, 503);
  assert.equal(upstream.destroyed, true);
});

test("a VM disabled while a request with no body is in flight does not have it sent again", async () => {
  const slowArrived = signal();
  const stub = await startModelStub((request, response, entry) => {
    if (entry.url === "/slow") {
      slowArrived.resolve();
      return;
    }
    replyOk(request, response, entry);
  });
  captureStderr();
  const { socket, state, gateway } = await startGateway({
    models: { anthropic: stub.origin },
  });
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  const pending = (async (): Promise<void> => {
    try {
      await claude(socket, "GET", "/slow", poolHeaders);
    } catch {
      return;
    }
  })();
  await within("the slow request at the provider", slowArrived.promise);
  state.disable("lima:work", "tester");
  await gateway.refresh();
  await within("the answer", pending);
  assert.equal(stub.requests.length, 2);
  assert.equal(stub.connections.length, 1);
});

test("an upstream connection that has been idle for longer than the idle timeout is closed, and the next request opens another", async () => {
  const stub = await startModelStub();
  const { socket } = await startGateway({
    models: { anthropic: stub.origin, upstreamIdleTimeout: 100 },
  });
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  const [first] = stub.connections;
  assert.ok(first);
  await within("the idle upstream connection to close", first.closed);
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  assert.deepEqual(
    stub.requests.map(({ connection }) => connection),
    [1, 2],
  );
});

test("the idle timeout does not cut a response that pauses for longer than it", async () => {
  const stub = await startModelStub((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("ab");
    setTimeout(() => {
      response.end("cd");
    }, 400);
  });
  const { socket } = await startGateway({
    models: { anthropic: stub.origin, upstreamIdleTimeout: 100 },
  });
  const reply = await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal(reply.status, 200);
  assert.equal(reply.body.toString(), "abcd");
});

test("a model request that is dispatched once stop() has begun is served with Connection: close", async () => {
  const stub = await startModelStub();
  const { socket, gateway, listener } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const held = holdRequests(listener);
  const agent = new https.Agent({ keepAlive: true });
  defer(() => {
    agent.destroy();
  });
  const answered = send(
    socket,
    "POST",
    "/v1/messages",
    Buffer.from("{}"),
    claudeName,
    poolHeaders,
    agent,
  );
  await within("the request to be parsed", held.parsed);
  const stopping = gateway.stop();
  held.deliver();
  const response = await within("the response", answered);
  assert.equal(response.status, 200);
  assert.equal(response.headers.connection, "close");
  assert.equal(stub.requests.length, 1);
  await within("stop()", stopping);
});

test("uploads whose upstream request cannot be created each close their connection and leave no listeners behind on its socket", async () => {
  const stub = await startModelStub();
  const { socket, listener } = await startGateway({
    models: { anthropic: stub.origin },
  });
  captureStderr();
  spyOn(http, "request").mockImplementation(() => {
    throw new Error("the upstream request cannot be created");
  });
  const watched = watchCloseListeners(listener);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  defer(() => {
    agent.destroy();
  });
  for (let round = 0; round < 8; round += 1) {
    const request = https.request({
      socketPath: socket,
      servername: claudeName,
      rejectUnauthorized: false,
      agent,
      method: "POST",
      path: "/v1/messages",
      headers: { host: claudeName, ...poolHeaders },
    });
    const failed = signal();
    const answered = new Promise<number>((resolve, reject) => {
      request.once("error", reject);
      request.once("response", (incoming) => {
        failed.resolve();
        incoming.resume();
        incoming.once("end", () => {
          resolve(incoming.statusCode ?? 0);
        });
      });
    });
    request.write('{"model":"m"');
    await within("the gateway to answer the failed upload", failed.promise);
    request.end("}");
    assert.equal(await within("the response to end", answered), 503);
  }
  assert.equal(stub.requests.length, 0);
  assert.equal(watched.connections.size, 8);
  assert.deepEqual(watched.finished, watched.counts);
});

interface PoolAnswer {
  status: number;
  type: string | undefined;
  text: string;
  json: {
    state: string;
    reason: string | null;
    accounts: {
      name: string;
      held: boolean;
      heldUntil: number | null;
      hold: string | null;
      holdEstimated: boolean | null;
      buckets: {
        bucket: string;
        utilization: number;
        expires: number;
        estimated: boolean;
      }[];
    }[];
  };
}

function requestPool(adminSocket: string, method = "GET"): Promise<PoolAnswer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { socketPath: adminSocket, path: "/pool", method, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () => {
          const text = Buffer.concat(chunks).toString();
          resolve({
            status: response.statusCode ?? 0,
            type: response.headers["content-type"],
            text,
            json: (text === "" ? null : JSON.parse(text)) as PoolAnswer["json"],
          });
        });
      },
    );
    request.once("error", reject);
    request.end();
  });
}

const poolStates: [string, PoolSpec, string, string | null][] = [
  ["unset", "unset", "unconfigured", null],
  ["missing", "missing", "unconfigured", null],
  [
    "invalid",
    { alpha: "sk-wrong-made-up-alpha-token" },
    "unusable",
    "account alpha must hold a token that starts with sk-ant-oat",
  ],
  ["empty", {}, "unconfigured", null],
  ["valid", bothAccounts, "usable", null],
];

for (const [name, pool, state, reason] of poolStates) {
  test(`GET /pool answers ${state} with ${name} accounts, and no token`, async () => {
    const stub = await startModelStub();
    captureStderr();
    const { root } = await startGateway({
      models: { anthropic: stub.origin, pool },
    });
    const answer = await requestPool(path.join(root, "admin.sock"));
    assert.equal(answer.status, 200);
    assert.equal(answer.type, "application/json");
    assert.equal(answer.json.state, state);
    assert.equal(answer.json.reason, reason);
    assert.deepEqual(
      answer.json.accounts,
      state === "usable"
        ? [
            {
              name: "alpha",
              held: false,
              heldUntil: null,
              hold: null,
              holdEstimated: null,
              buckets: [],
            },
            {
              name: "bravo",
              held: false,
              heldUntil: null,
              hold: null,
              holdEstimated: null,
              buckets: [],
            },
          ]
        : [],
    );
    noSecrets(answer.text);
  });
}

test("the admin socket answers 404 to /pool with another method, and /sync is as before", async () => {
  const stub = await startModelStub();
  const { root } = await startGateway({ models: { anthropic: stub.origin } });
  const adminSocket = path.join(root, "admin.sock");
  assert.equal((await requestPool(adminSocket, "POST")).status, 404);
  assert.equal((await requestPool(adminSocket, "DELETE")).status, 404);
  assert.equal(await requestSync(adminSocket), 200);
});

test("GET /pool shows a utilization reading and a hold that a pooled response caused, and no token", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  let rejecting = false;
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response
        .writeHead(
          rejecting ? 429 : 200,
          rejecting
            ? [
                "content-type",
                "application/json",
                "anthropic-ratelimit-unified-status",
                "rejected",
                "anthropic-ratelimit-unified-reset",
                String(reset),
              ]
            : [
                "content-type",
                "application/json",
                "anthropic-ratelimit-unified-5h-utilization",
                "0.25",
                "anthropic-ratelimit-unified-5h-reset",
                String(reset),
              ],
        )
        .end("{}");
    });
  });
  captureStderr();
  const { root, socket } = await startGateway({
    models: { anthropic: stub.origin, pool: { alpha: tokens.alpha } },
  });
  const adminSocket = path.join(root, "admin.sock");
  const post = async (): Promise<ModelReply> =>
    claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal((await post()).status, 200);
  const reading = await requestPool(adminSocket);
  assert.deepEqual(reading.json.accounts, [
    {
      name: "alpha",
      held: false,
      heldUntil: null,
      hold: null,
      holdEstimated: null,
      buckets: [
        {
          bucket: "5h",
          utilization: 0.25,
          expires: reset * 1000,
          estimated: false,
        },
      ],
    },
  ]);
  rejecting = true;
  assert.equal((await post()).status, 429);
  const held = await requestPool(adminSocket);
  const [account] = held.json.accounts;
  assert.ok(account);
  assert.equal(account.held, true);
  assert.equal(account.heldUntil, reset * 1000);
  assert.equal(account.hold, "limit");
  assert.equal(account.holdEstimated, false);
  noSecrets(reading.text, held.text);
});

test("GET /pool changes only after /sync, keeping the readings of an account that is unchanged", async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const stub = await startModelStub((_request, response, entry) => {
    void entry.ended.then(() => {
      response
        .writeHead(200, [
          "content-type",
          "application/json",
          "anthropic-ratelimit-unified-5h-utilization",
          "0.5",
          "anthropic-ratelimit-unified-5h-reset",
          String(reset),
        ])
        .end("{}");
    });
  });
  captureStderr();
  const { root, poolDirectory, socket } = await startGateway({
    models: { anthropic: stub.origin, pool: { alpha: tokens.alpha } },
  });
  const adminSocket = path.join(root, "admin.sock");
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  writeFileSync(path.join(poolDirectory, "bravo"), tokens.bravo, {
    mode: 0o600,
  });
  const before = await requestPool(adminSocket);
  assert.deepEqual(
    before.json.accounts.map(({ name }) => name),
    ["alpha"],
  );
  assert.equal(await requestSync(adminSocket), 200);
  const added = await requestPool(adminSocket);
  assert.deepEqual(
    added.json.accounts.map(({ name, buckets }) => [name, buckets.length]),
    [
      ["alpha", 1],
      ["bravo", 0],
    ],
  );
  rmSync(path.join(poolDirectory, "alpha"));
  rmSync(path.join(poolDirectory, "bravo"));
  assert.equal(await requestSync(adminSocket), 200);
  const emptied = await requestPool(adminSocket);
  assert.equal(emptied.json.state, "unconfigured");
  assert.equal(emptied.json.reason, null);
  assert.deepEqual(emptied.json.accounts, []);
  noSecrets(before.text, added.text, emptied.text);
});

const fireworksName = "api.fireworks.ai";
const keys = {
  one: "fw-made-up-one",
  two: "fw-made-up-two",
} as const;

function fireworks(
  socket: string,
  method: string,
  target: string,
  headers: Record<string, string | string[]> = {},
  body?: Buffer | string,
): Promise<ModelReply> {
  return modelClient(
    socket,
    method,
    target,
    { host: fireworksName, ...headers },
    body,
  ).response;
}

function keyFile(content: string | Buffer | null): string {
  const directory = mkdtempSync(path.join(tmpdir(), "cog-key-"));
  defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const file = path.join(directory, "FIREWORKS_API_KEY");
  if (content !== null) {
    writeFileSync(file, content);
  }
  return file;
}

async function startFireworks(
  content: string | Buffer | null,
  respond?: Parameters<typeof startModelStub>[0],
  pool?: PoolSpec,
): Promise<
  Awaited<ReturnType<typeof startGateway>> & {
    file: string;
    provider: ModelStub;
    anthropic: ModelStub;
  }
> {
  const provider = await startModelStub(respond);
  const anthropic = await startModelStub();
  const file = keyFile(content);
  const started = await startGateway({
    models: {
      anthropic: anthropic.origin,
      fireworks: provider.origin,
      fireworksKeyFile: file,
      pool: pool ?? { alpha: tokens.alpha },
    },
  });
  return { ...started, file, provider, anthropic };
}

function noKeys(...shown: unknown[]): void {
  noSecrets(...shown);
  const text = JSON.stringify(shown);
  for (const key of Object.values(keys)) {
    assert.ok(!text.includes(key), "a key is shown");
  }
}

const unavailable = "the Fireworks key is not usable on the Mac";

test("a Fireworks request with the placeholder reaches Fireworks with the key in the Authorization line's place and spelling, and the rest of the list as sent", async () => {
  const { socket, instance, state, provider, anthropic } = await startFireworks(
    ` ${keys.one}\r\n`,
  );
  const stderr = captureStderr();
  const audit = recordFinishes(state);
  const reply = await exchange(
    socket,
    fireworksName,
    "POST /inference/v1/messages?beta=true HTTP/1.1\r\n" +
      "Host: api.fireworks.ai\r\n" +
      "X-Dup: one\r\n" +
      "aUtHoRiZaTiOn: Bearer cog\r\n" +
      "x-dup: two\r\n" +
      "Cookie: session=guest\r\n" +
      "User-Agent: claude-cli/2.1 (external, cli)\r\n" +
      "Connection: close, TE\r\n" +
      "TE: trailers\r\n" +
      "Content-Length: 2\r\n" +
      "X-Same: 1\r\n" +
      "X-Same: 2\r\n\r\n{}",
  );
  assert.equal(statusOf(reply), 200);
  assert.equal(anthropic.requests.length, 0);
  const [seen] = provider.requests;
  assert.ok(seen);
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/inference/v1/messages?beta=true");
  assert.deepEqual(pairsOf(seen.rawHeaders), [
    "Host: api.fireworks.ai",
    "X-Dup: one",
    `aUtHoRiZaTiOn: Bearer ${keys.one}`,
    "x-dup: two",
    "Cookie: session=guest",
    "User-Agent: claude-cli/2.1 (external, cli)",
    "Content-Length: 2",
    "X-Same: 1",
    "X-Same: 2",
    "Connection: keep-alive",
  ]);
  assert.equal(seen.body.toString(), "{}");
  await within("the audit row", audit.first);
  const [row, ...others] = state.logs(instance.id);
  assert.deepEqual(others, []);
  assert.equal(row?.operation, "model.fireworks");
  assert.equal(row.repository, null);
  assert.equal(row.allowed, true);
  assert.equal(row.reason, "fireworks key");
  assert.equal(row.outcome, "completed");
  assert.equal(row.upstreamStatus, 200);
  noKeys(state.logs(instance.id), stderr, reply);
  assert.deepEqual(stderr, []);
});

test("a Fireworks request with no Authorization is forwarded as sent, whether or not the key file exists", async () => {
  for (const content of [keys.one, null]) {
    const { socket, instance, state, provider } = await startFireworks(content);
    const audit = recordFinishes(state);
    const reply = await fireworks(socket, "HEAD", "/inference/api/hello", {
      "X-Dup": ["one", "two"],
      Cookie: "session=guest",
    });
    assert.equal(reply.status, 200);
    const [seen] = provider.requests;
    assert.ok(seen);
    assert.equal(seen.url, "/inference/api/hello");
    assert.deepEqual(headerValues(seen.rawHeaders, "authorization"), []);
    assert.deepEqual(headerValues(seen.rawHeaders, "x-dup"), ["one", "two"]);
    await within("the audit row", audit.first);
    const [row, ...others] = state.logs(instance.id);
    assert.deepEqual(others, []);
    assert.equal(row?.operation, "model.fireworks");
    assert.equal(row.allowed, true);
    assert.equal(row.reason, "no credential");
  }
});

test("Fireworks targets reach the provider as written", async () => {
  const { socket, provider } = await startFireworks(keys.one);
  const targets = [
    "/inference/v1/messages?beta=true",
    "/inference/api/hello",
    "//x",
    "/inference/p%2fq/%7e?a={b}&c=%zz",
  ];
  for (const target of targets) {
    for (const headers of [poolHeaders, {}]) {
      assert.equal(
        (await fireworks(socket, "POST", target, headers, "{}")).status,
        200,
        target,
      );
    }
  }
  assert.deepEqual(
    provider.requests.map(({ url }) => url),
    targets.flatMap((target) => [target, target]),
  );
});

test("a Fireworks event stream, its status and its reason phrase reach the client as they come", async () => {
  const release = signal();
  const { socket, provider } = await startFireworks(
    keys.one,
    (_request, response, entry) => {
      void entry.ended.then(async () => {
        response.writeHead(207, "Partly Fine", {
          "content-type": "text/event-stream",
          "x-fireworks-note": "kept",
        });
        response.write("data: 1\n\n");
        await release.promise;
        response.end("data: 2\n\n");
      });
    },
  );
  const client = modelClient(
    socket,
    "POST",
    "/inference/v1/messages",
    { host: fireworksName, ...poolHeaders },
    "{}",
  );
  await within("the first event", client.firstData);
  release.resolve();
  const reply = await client.response;
  assert.equal(reply.status, 207);
  assert.equal(reply.statusMessage, "Partly Fine");
  assert.equal(reply.headers["x-fireworks-note"], "kept");
  assert.equal(reply.body.toString(), "data: 1\n\ndata: 2\n\n");
  assert.equal(provider.requests.length, 1);
});

test("Fireworks requests that break the rules are refused before anything is forwarded", async () => {
  const stderr = captureStderr();
  const { socket, instance, state, provider, anthropic } = await startFireworks(
    keys.one,
  );
  const target = "/inference/v1/messages";
  const requests: [string, Record<string, string | string[]>][] = [
    ["POST", { ...poolHeaders, "x-api-key": "k" }],
    ["POST", { "x-api-key": "k" }],
    ["POST", { authorization: "Bearer guest" }],
    ["POST", { authorization: `Bearer ${keys.one}` }],
    ["POST", { authorization: "bearer cog" }],
    ["POST", { authorization: ["Bearer cog", "Bearer cog"] }],
    ["POST", { ...poolHeaders, connection: "host" }],
    ["POST", { ...poolHeaders, connection: "authorization" }],
    ["TRACE", poolHeaders],
  ];
  for (const [method, headers] of requests) {
    const reply = await fireworks(socket, method, target, headers, "{}");
    assert.equal(reply.status, 403, JSON.stringify(headers));
    assert.equal(reply.headers["x-should-retry"], "false");
    assert.equal(claudeError(reply).type, "permission_error");
    noKeys(reply.body.toString());
  }
  const raw = [
    rawRequest(
      "POST",
      "http://api.fireworks.ai/x",
      fireworksName,
      "content-length: 0",
    ),
    rawRequest("POST", "*", fireworksName, "content-length: 0"),
    rawRequest(
      "GET",
      "/x",
      fireworksName,
      "transfer-encoding: chunked",
      "0\r\n\r\n",
    ),
    rawRequest(
      "POST",
      "/x",
      fireworksName,
      "host: api.fireworks.ai\r\ncontent-length: 2",
      "{}",
    ),
    rawRequest(
      "POST",
      "/x",
      fireworksName,
      "authorization: Bearer cog\r\ncontent-length: 2\r\ncontent-length: 2",
      "{}",
    ),
    rawRequest(
      "POST",
      "/x",
      fireworksName,
      "authorization: Bearer cog\r\ncontent-length: 2\r\ntransfer-encoding: chunked",
      "{}",
    ),
  ];
  for (const request of raw) {
    const reply = await exchange(socket, fireworksName, request);
    assert.ok([400, 403].includes(statusOf(reply)), request);
  }
  assert.equal(provider.requests.length, 0);
  assert.equal(anthropic.requests.length, 0);
  const rows = state.logs(instance.id);
  assert.ok(rows.length >= requests.length);
  for (const row of rows) {
    assert.equal(row.allowed, false);
    assert.equal(row.operation, "model.fireworks");
    assert.equal(row.outcome, "denied");
  }
  noKeys(rows, stderr);
});

test("the Fireworks health path is answered locally whatever the key file holds", async () => {
  for (const content of [keys.one, null, "two words"]) {
    captureStderr();
    const { socket, instance, state, provider } = await startFireworks(content);
    const audit = recordFinishes(state);
    const reply = await fireworks(socket, "GET", "/__cog__/health");
    assert.equal(reply.status, 200);
    assert.equal(reply.body.toString(), "cog ready\n");
    await within("the audit row", audit.first);
    assert.equal(provider.requests.length, 0);
    const [row, ...others] = state.logs(instance.id);
    assert.deepEqual(others, []);
    assert.equal(row?.operation, "public.read");
    assert.equal(row.reason, "anonymous read");
  }
});

test("the key file is read for each credentialed request, and a missing file stops only those, silently", async () => {
  const stderr = captureStderr();
  const { socket, file, provider, instance, state } = await startFireworks(
    `${keys.one}\n`,
  );
  const post = (headers: Record<string, string>): Promise<ModelReply> =>
    fireworks(socket, "POST", "/inference/v1/messages", headers, "{}");
  assert.equal((await post(poolHeaders)).status, 200);
  writeFileSync(file, `${keys.two}\n`);
  assert.equal((await post(poolHeaders)).status, 200);
  rmSync(file);
  const gone = await post(poolHeaders);
  assert.equal(gone.status, 503);
  assert.deepEqual(claudeError(gone), {
    type: "api_error",
    message: `cog gateway: ${unavailable}`,
  });
  assert.equal((await post({})).status, 200);
  writeFileSync(file, `${keys.one}\n`);
  assert.equal((await post(poolHeaders)).status, 200);
  assert.deepEqual(
    provider.requests.map((entry) => entry.headers.authorization),
    [
      `Bearer ${keys.one}`,
      `Bearer ${keys.two}`,
      undefined,
      `Bearer ${keys.one}`,
    ],
  );
  assert.deepEqual(stderr, []);
  const rows = state.logs(instance.id);
  assert.deepEqual(
    rows.map(({ allowed, reason }) => [allowed, reason]).toReversed(),
    [
      [true, "fireworks key"],
      [true, "fireworks key"],
      [false, unavailable],
      [true, "no credential"],
      [true, "fireworks key"],
    ],
  );
  noKeys(rows, stderr);
});

test("a key file that breaks the reading rule makes credentialed Fireworks requests 503, names no content, and leaves other requests alone", async () => {
  const bad: [string, string | Buffer][] = [
    ["an empty file", ""],
    ["only whitespace", " \r\n\t\n"],
    ["two words", `${keys.one} ${keys.two}`],
    ["two lines", `${keys.one}\n${keys.two}\n`],
    ["a tab inside", `${keys.one}\t${keys.two}`],
    ["a vertical tab inside", `${keys.one}\v${keys.two}`],
    ["a control character", `${keys.one}\u{1}`],
    ["a NUL", `${keys.one}\0`],
    ["a DEL", `${keys.one}\u{7F}`],
    ["a non-ASCII byte", Buffer.from([...Buffer.from(keys.one), 0xe9])],
    ["a UTF-8 character", `${keys.one}é`],
    ["too many bytes", `${"k".repeat(4096)}\n`],
    ["too much padding", `${keys.one}${" ".repeat(4100)}`],
  ];
  for (const [what, content] of bad) {
    const stderr = captureStderr();
    const { socket, provider, instance, state } = await startFireworks(content);
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await fireworks(
        socket,
        "POST",
        "/inference/v1/messages",
        poolHeaders,
        "{}",
      );
      assert.equal(reply.status, 503, what);
      assert.deepEqual(claudeError(reply), {
        type: "api_error",
        message: `cog gateway: ${unavailable}`,
      });
    }
    assert.equal(provider.requests.length, 0, what);
    assert.equal(stderr.length, 1, what);
    assert.match(
      stderr[0] ?? "",
      /^cog: Fireworks key file .*FIREWORKS_API_KEY .+\n$/,
    );
    for (const row of state.logs(instance.id)) {
      assert.equal(row.allowed, false);
      assert.equal(row.operation, "model.fireworks");
      assert.equal(row.reason, unavailable);
    }
    noKeys(state.logs(instance.id), stderr);
    assert.equal(
      (await fireworks(socket, "GET", "/inference/api/hello")).status,
      200,
    );
    mock.restore();
  }
});

test("a key file that is a directory or a named pipe makes credentialed requests 503 without waiting for it", async () => {
  captureStderr();
  const directory = mkdtempSync(path.join(tmpdir(), "cog-key-"));
  defer(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  mkdirSync(path.join(directory, "folder"));
  const pipe = path.join(directory, "pipe");
  assert.equal(spawnSync("mkfifo", [pipe]).status, 0);
  for (const file of [path.join(directory, "folder"), pipe]) {
    const provider = await startModelStub();
    const { socket } = await startGateway({
      models: { fireworks: provider.origin, fireworksKeyFile: file },
    });
    const reply = await fireworks(
      socket,
      "POST",
      "/inference/v1/messages",
      poolHeaders,
      "{}",
    );
    assert.equal(reply.status, 503, file);
    assert.equal(provider.requests.length, 0);
  }
});

test("a key file that follows the reading rule is used", async () => {
  const punctuation = "!\"#$%&'()*+,-./:;<=>?@[]^_`{|}~";
  const good: [string, string, string][] = [
    ["a trailing newline", `${keys.one}\n`, keys.one],
    ["carriage returns", `\r\n ${keys.one} \r\n`, keys.one],
    ["a carriage return inside", "fw-made\r-up", "fw-made-up"],
    ["the byte limit", `${"k".repeat(4095)}\n`, "k".repeat(4095)],
    ["visible punctuation", punctuation, punctuation],
  ];
  for (const [what, content, expected] of good) {
    const { socket, provider } = await startFireworks(content);
    const reply = await fireworks(
      socket,
      "POST",
      "/inference/v1/messages",
      poolHeaders,
      "{}",
    );
    assert.equal(reply.status, 200, what);
    assert.equal(
      provider.requests[0]?.headers.authorization,
      `Bearer ${expected}`,
      what,
    );
  }
  const provider = await startModelStub();
  const file = keyFile(null);
  const real = `${file}.real`;
  writeFileSync(real, `${keys.two}\n`);
  symlinkSync(real, file);
  const { socket } = await startGateway({
    models: { fireworks: provider.origin, fireworksKeyFile: file },
  });
  await fireworks(socket, "POST", "/inference/v1/messages", poolHeaders, "{}");
  assert.equal(
    provider.requests[0]?.headers.authorization,
    `Bearer ${keys.two}`,
  );
});

test("the stderr line is written once per changed reason, and never for a missing file, a dangling link or an option that was not given", async () => {
  const stderr = captureStderr();
  const { socket, file } = await startFireworks(null);
  const credentialed = async (): Promise<number> =>
    (
      await fireworks(
        socket,
        "POST",
        "/inference/v1/messages",
        poolHeaders,
        "{}",
      )
    ).status;
  assert.equal(await credentialed(), 503);
  symlinkSync(`${file}.nowhere`, file);
  assert.equal(await credentialed(), 503);
  rmSync(file);
  assert.deepEqual(stderr, []);
  writeFileSync(file, "");
  await credentialed();
  await credentialed();
  assert.equal(stderr.length, 1);
  writeFileSync(file, "a b");
  await credentialed();
  assert.equal(stderr.length, 2);
  assert.notEqual(stderr[0], stderr[1]);
  writeFileSync(file, keys.one);
  assert.equal(await credentialed(), 200);
  writeFileSync(file, "a b");
  await credentialed();
  assert.equal(stderr.length, 3);
  assert.equal(stderr[2], stderr[1]);
  noKeys(stderr);

  const quiet = captureStderr();
  const provider = await startModelStub();
  const unset = await startGateway({ models: { fireworks: provider.origin } });
  const reply = await fireworks(
    unset.socket,
    "POST",
    "/inference/v1/messages",
    poolHeaders,
    "{}",
  );
  assert.equal(reply.status, 503);
  assert.deepEqual(quiet, []);
  assert.equal(provider.requests.length, 0);
});

test("a Fireworks fault does not touch Claude, and a Claude pool fault does not touch Fireworks", async () => {
  captureStderr();
  const broken = await startFireworks("two words");
  assert.equal(
    (
      await fireworks(
        broken.socket,
        "POST",
        "/inference/v1/messages",
        poolHeaders,
        "{}",
      )
    ).status,
    503,
  );
  const claudeReply = await claude(
    broken.socket,
    "POST",
    "/v1/messages",
    poolHeaders,
    "{}",
  );
  assert.equal(claudeReply.status, 200);
  assert.equal(broken.anthropic.requests.length, 1);
  assert.equal(
    broken.anthropic.requests[0]?.headers.authorization,
    `Bearer ${accountToken}`,
  );
  const fine = await startFireworks(keys.one, undefined, "missing");
  assert.equal(
    (await claude(fine.socket, "POST", "/v1/messages", poolHeaders, "{}"))
      .status,
    503,
  );
  const reply = await fireworks(
    fine.socket,
    "POST",
    "/inference/v1/messages",
    poolHeaders,
    "{}",
  );
  assert.equal(reply.status, 200);
  assert.equal(
    fine.provider.requests[0]?.headers.authorization,
    `Bearer ${keys.one}`,
  );
});

test("a placeholder request never gets the other host's credential or reaches the other host's upstream, whatever its SNI", async () => {
  const { socket, provider, anthropic } = await startFireworks(keys.one);
  for (const servername of [claudeName, fireworksName]) {
    for (const [host, target] of [
      [fireworksName, "/v1/messages"],
      [claudeName, "/inference/v1/messages"],
    ] as const) {
      const request = https.request({
        socketPath: socket,
        servername,
        rejectUnauthorized: false,
        method: "POST",
        path: target,
        agent: false,
        headers: { host, ...poolHeaders },
      });
      defer(() => {
        request.destroy();
      });
      const answered = once(request, "response");
      request.end("{}");
      const [response] = (await within("the answer", answered)) as [
        IncomingMessage,
      ];
      response.resume();
      assert.equal(response.statusCode, 200);
    }
  }
  assert.equal(provider.requests.length, 2);
  assert.equal(anthropic.requests.length, 2);
  for (const entry of provider.requests) {
    assert.deepEqual(headerValues(entry.rawHeaders, "host"), [fireworksName]);
    assert.equal(entry.headers.authorization, `Bearer ${keys.one}`);
  }
  for (const entry of anthropic.requests) {
    assert.deepEqual(headerValues(entry.rawHeaders, "host"), [claudeName]);
    assert.equal(entry.headers.authorization, `Bearer ${accountToken}`);
  }
  for (const host of [
    "api.fireworks.ai:443",
    "api.fireworks.ai.",
    "fireworks.ai",
  ]) {
    const reply = await fireworks(
      socket,
      "POST",
      "/x",
      { host, ...poolHeaders },
      "{}",
    );
    assert.equal(reply.status, 403, host);
  }
  assert.equal(provider.requests.length, 2);
  assert.equal(anthropic.requests.length, 2);
});

test("Fireworks responses are not read for rate limits, so the pool's choice is unchanged", async () => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const { socket, anthropic, instance } = await startFireworks(
    keys.one,
    (_request, response, entry) => {
      void entry.ended.then(() => {
        response
          .writeHead(429, {
            "anthropic-ratelimit-unified-status": "rejected",
            "anthropic-ratelimit-unified-reset": reset,
          })
          .end("{}");
      });
    },
    bothAccounts,
  );
  const reply = await fireworks(
    socket,
    "POST",
    "/inference/v1/messages",
    poolHeaders,
    "{}",
  );
  assert.equal(reply.status, 429);
  await claude(socket, "POST", "/v1/messages", poolHeaders, "{}");
  assert.equal(tokenSeen(lastRequest(anthropic)), firstAccount(instance.id));
});

test("a Fireworks upstream that fails is a retryable 503 and a gateway-error row, with no key reported", async () => {
  const stderr = captureStderr();
  const { socket, instance, state } = await startFireworks(
    keys.one,
    (request, _response, entry) => {
      void entry.ended.then(() => {
        request.socket.destroy();
      });
    },
  );
  const reply = await fireworks(
    socket,
    "POST",
    "/inference/v1/messages",
    poolHeaders,
    "{}",
  );
  assert.equal(reply.status, 503);
  assert.equal(reply.headers["x-should-retry"], undefined);
  assert.deepEqual(
    state.logs(instance.id).map(({ outcome, operation }) => ({
      outcome,
      operation,
    })),
    [{ outcome: "gateway-error", operation: "model.fireworks" }],
  );
  noKeys(state.logs(instance.id), stderr, reply.body.toString());
});

test("Fireworks requests use the 600 s timeout, a safe body-less one is replayed once on a stale connection, and a VM's one agent serves both hosts but no other VM", async () => {
  const requested = spyOn(http, "request");
  let reused = 0;
  const { socket, provider, anthropic, state, gateway } = await startFireworks(
    keys.one,
    (request, response, entry) => {
      if (
        entry.connection === 1 &&
        provider.requests.filter((other) => other.connection === 1).length > 1
      ) {
        reused += 1;
        request.socket.destroy();
        return;
      }
      replyOk(request, response, entry);
    },
  );
  assert.equal(
    (
      await fireworks(
        socket,
        "POST",
        "/inference/v1/messages",
        poolHeaders,
        "{}",
      )
    ).status,
    200,
  );
  assert.equal(
    (await fireworks(socket, "GET", "/inference/v1/models", poolHeaders))
      .status,
    200,
  );
  assert.equal(reused, 1);
  assert.deepEqual(
    provider.requests.map(({ method, connection }) => [method, connection]),
    [
      ["POST", 1],
      ["GET", 1],
      ["GET", 2],
    ],
  );
  assert.equal(
    provider.requests[2]?.headers.authorization,
    `Bearer ${keys.one}`,
  );
  assert.equal(
    (await claude(socket, "POST", "/v1/messages", poolHeaders, "{}")).status,
    200,
  );
  assert.equal(anthropic.connections.length, 1);
  const calls = requested.mock.calls.map(([target, options]) => ({
    origin: String(target instanceof URL ? target.origin : target),
    timeout: (options as http.RequestOptions | undefined)?.timeout,
    agent: (options as http.RequestOptions | undefined)?.agent,
  }));
  assert.deepEqual(
    calls.map(({ origin, timeout }) => [origin, timeout]),
    [
      [provider.origin, 600_000],
      [provider.origin, 600_000],
      [provider.origin, 600_000],
      [anthropic.origin, 600_000],
    ],
  );
  const agents = new Set(calls.map(({ agent }) => agent));
  assert.equal(agents.size, 1);
  const other = state.register(
    "lima:other",
    path.join(path.dirname(socket), "other.sock"),
    "tester",
  );
  await gateway.refresh();
  assert.equal(
    (
      await fireworks(
        other.socket,
        "POST",
        "/inference/v1/messages",
        poolHeaders,
        "{}",
      )
    ).status,
    200,
  );
  assert.deepEqual(provider.connections.length, 3);
  assert.equal(provider.requests.at(-1)?.connection, 3);
});

test("an http upstream for one model host and a TLS upstream for the other are each reached from one VM, in either order", async () => {
  const secure: string[] = [];
  const upstream = https.createServer(
    { cert: readFileSync(certificate), key: readFileSync(key) },
    (request, response) => {
      secure.push(request.url ?? "");
      request.resume();
      response.writeHead(200, { "content-length": "2" }).end("ok");
    },
  );
  await new Promise<void>((resolve) => {
    upstream.listen(0, "127.0.0.1", resolve);
  });
  defer(async () => {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => {
      upstream.close(() => {
        resolve();
      });
    });
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const NativeAgent = https.Agent;
  const mutable = https as { Agent: unknown };
  mutable.Agent = class extends NativeAgent {
    constructor(options?: https.AgentOptions) {
      super({
        ...options,
        ca: readFileSync(certificate),
        checkServerIdentity: () => {
          return;
        },
      });
    }
  };
  defer(() => {
    mutable.Agent = NativeAgent;
  });
  const plain = await startModelStub();
  const { socket, state, gateway } = await startGateway({
    models: {
      anthropic: plain.origin,
      fireworks: `https://127.0.0.1:${String(address.port)}`,
    },
  });
  const other = state.register(
    "lima:other",
    path.join(path.dirname(socket), "other.sock"),
    "tester",
  );
  await gateway.refresh();
  const reach = async (vm: string, host: "claude" | "fireworks") =>
    host === "claude"
      ? claude(vm, "POST", "/v1/messages", {}, "{}")
      : fireworks(vm, "POST", "/inference/v1/messages", {}, "{}");
  for (const [vm, order] of [
    [socket, ["claude", "fireworks"]],
    [other.socket, ["fireworks", "claude"]],
  ] as const) {
    for (const host of order) {
      assert.equal((await reach(vm, host)).status, 200, host);
    }
  }
  assert.deepEqual(
    plain.requests.map(({ url }) => url),
    ["/v1/messages", "/v1/messages"],
  );
  assert.deepEqual(secure, [
    "/inference/v1/messages",
    "/inference/v1/messages",
  ]);
});

function sendModel(
  socket: string,
  method: string,
  target: string,
  body: Buffer | Buffer[],
  agent: https.Agent,
  headers: Record<string, string> = {},
): ReturnType<typeof send> {
  return send(
    socket,
    method,
    target,
    body,
    claudeName,
    {
      authorization: "Bearer cog",
      ...headers,
    },
    agent,
  );
}

function keepAliveAgent(): https.Agent {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  defer(() => {
    agent.destroy();
  });
  return agent;
}

function countConnections(listener: https.Server): { count: () => number } {
  let total = 0;
  listener.on("secureConnection", () => {
    total += 1;
  });
  return { count: () => total };
}

const largeBody = Buffer.alloc(3_000_000, 0x61);

test("a provider that resets the connection after the upload began is a 503 that closes the guest's connection, so a retry on the same keep-alive agent opens another and succeeds", async () => {
  let seen = 0;
  const stub = await startModelStub((request, response, entry) => {
    seen += 1;
    if (seen === 1) {
      request.once("data", () => {
        request.socket.resetAndDestroy();
      });
      return;
    }
    replyOk(request, response, entry);
  });
  const stderr = captureStderr();
  const { socket, listener } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const connections = countConnections(listener);
  const agent = keepAliveAgent();
  const first = await within(
    "the 503",
    sendModel(socket, "POST", "/v1/messages", largeBody, agent),
  );
  assert.equal(first.status, 503);
  assert.equal(first.headers.connection, "close");
  const retry = await within(
    "the retry",
    sendModel(socket, "POST", "/v1/messages", Buffer.from("{}"), agent),
  );
  assert.equal(retry.status, 200);
  assert.equal(connections.count(), 2);
  assert.match(stderr.join(""), /gateway request failed/);
});

test("a refusal that leaves the upload unread closes the guest's connection, and the next request on the agent opens another", async () => {
  const stub = await startModelStub();
  const { socket, listener } = await startGateway({
    models: { anthropic: stub.origin },
  });
  const connections = countConnections(listener);
  const agent = keepAliveAgent();
  const refused = await within(
    "the refusal",
    sendModel(socket, "POST", "/v1/messages", largeBody, agent, {
      authorization: "Bearer not-cog",
    }),
  );
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.connection, "close");
  const next = await within(
    "the next request",
    sendModel(socket, "POST", "/v1/messages", Buffer.from("{}"), agent),
  );
  assert.equal(next.status, 200);
  assert.equal(connections.count(), 2);
});

// eslint-disable-next-line unicorn/prefer-event-target -- A ClientRequest is an EventEmitter.
class FakeUpstream extends EventEmitter {
  readonly written: string[] = [];
  ended = false;
  destroyed = 0;
  private readonly accepts: boolean;

  constructor(accepts: boolean) {
    super();
    this.accepts = accepts;
  }

  write(chunk: Buffer): boolean {
    this.written.push(chunk.toString());
    return this.accepts;
  }

  end(): void {
    this.ended = true;
  }

  destroy(): void {
    this.destroyed += 1;
  }
}

function guestBody(chunks: string[]): {
  body: Parameters<typeof sendBody>[1];
  unread: () => number;
} {
  const pending = [...chunks];
  const remaining: AsyncIterator<Buffer> = {
    next: () =>
      Promise.resolve(
        pending.length === 0
          ? { done: true, value: undefined }
          : { done: false, value: Buffer.from(pending.shift() ?? "") },
      ),
  };
  return {
    body: { buffered: Buffer.from("a"), remaining },
    unread: () => pending.length,
  };
}

test("a body is sent to an upstream that takes every write", async () => {
  const upstream = new FakeUpstream(true);
  const { body, unread } = guestBody(["b", "c"]);
  await sendBody(upstream as unknown as ClientRequest, body, signal().promise);
  assert.deepEqual(upstream.written, ["a", "b", "c"]);
  assert.equal(upstream.ended, true);
  assert.equal(upstream.destroyed, 0);
  assert.equal(unread(), 0);
});

test("a body waits for the upstream to drain, and goes on", async () => {
  const upstream = new FakeUpstream(false);
  upstream.on("newListener", (event) => {
    if (event === "drain") {
      queueMicrotask(() => {
        upstream.emit("drain");
      });
    }
  });
  const { body, unread } = guestBody(["b", "c"]);
  await sendBody(upstream as unknown as ClientRequest, body, signal().promise);
  assert.deepEqual(upstream.written, ["a", "b", "c"]);
  assert.equal(upstream.ended, true);
  assert.equal(upstream.destroyed, 0);
  assert.equal(unread(), 0);
});

test("an upstream that is done while a write waits to drain is cut off, and the rest of the body is read and dropped", async () => {
  const upstream = new FakeUpstream(false);
  const { body, unread } = guestBody(["b", "c", "d"]);
  const done = signal();
  done.resolve();
  await within(
    "the body to be read",
    sendBody(upstream as unknown as ClientRequest, body, done.promise),
  );
  assert.deepEqual(upstream.written, ["a"]);
  assert.equal(upstream.ended, false);
  assert.equal(upstream.destroyed, 1);
  assert.equal(unread(), 0);
  assert.equal(upstream.listenerCount("drain"), 0);
  assert.equal(upstream.listenerCount("error"), 0);
});

test("an upstream that fails while a write waits to drain fails the body", async () => {
  const upstream = new FakeUpstream(false);
  const { body } = guestBody(["b"]);
  const sending = sendBody(
    upstream as unknown as ClientRequest,
    body,
    signal().promise,
  );
  await delay(1);
  upstream.emit("error", new Error("reset"));
  await assert.rejects(within("the failure", sending), /reset/);
  assert.equal(upstream.listenerCount("drain"), 0);
  assert.equal(upstream.listenerCount("error"), 0);
});

test("an upstream that stops reading while a write waits to drain fails the body once the limit passes", async () => {
  const upstream = new FakeUpstream(false);
  const { body } = guestBody(["b"]);
  await assert.rejects(
    within(
      "the stall",
      sendBody(
        upstream as unknown as ClientRequest,
        body,
        signal().promise,
        20,
      ),
    ),
    /stopped reading/,
  );
  assert.equal(upstream.listenerCount("drain"), 0);
  assert.equal(upstream.listenerCount("error"), 0);
});

test("a body that waits to drain many times adds one reaction to upstreamDone and leaves no listener on the upstream", async () => {
  const upstream = new FakeUpstream(false);
  upstream.on("newListener", (event) => {
    if (event === "drain") {
      queueMicrotask(() => {
        upstream.emit("drain");
      });
    }
  });
  const { body, unread } = guestBody(Array.from({ length: 20 }, () => "b"));
  const done = signal();
  const reactions = spyOn(done.promise, "then");
  await sendBody(upstream as unknown as ClientRequest, body, done.promise);
  assert.equal(upstream.written.length, 21);
  assert.equal(upstream.ended, true);
  assert.equal(upstream.destroyed, 0);
  assert.equal(unread(), 0);
  assert.equal(reactions.mock.calls.length, 1);
  assert.equal(upstream.listenerCount("drain"), 0);
  assert.equal(upstream.listenerCount("error"), 0);
});

test("an upstream that is done between two writes cuts off the next write that does not drain, and the rest of the body is read and dropped", async () => {
  const upstream = new FakeUpstream(false);
  upstream.on("newListener", (event) => {
    if (event === "drain" && upstream.written.length === 1) {
      queueMicrotask(() => {
        upstream.emit("drain");
      });
    }
  });
  const { body, unread } = guestBody(["b", "c", "d"]);
  const done = signal();
  const read = body.remaining.next.bind(body.remaining);
  body.remaining.next = async () => {
    done.resolve();
    await nextTurn();
    return read();
  };
  await within(
    "the body to be read",
    sendBody(upstream as unknown as ClientRequest, body, done.promise),
  );
  assert.deepEqual(upstream.written, ["a", "b"]);
  assert.equal(upstream.ended, false);
  assert.equal(upstream.destroyed, 1);
  assert.equal(unread(), 0);
  assert.equal(upstream.listenerCount("drain"), 0);
  assert.equal(upstream.listenerCount("error"), 0);
});

function chunksOf(chunks: string[]): AsyncIterator<Buffer> {
  const pending = [...chunks];
  return {
    next: () =>
      Promise.resolve(
        pending.length === 0
          ? { done: true, value: undefined }
          : { done: false, value: Buffer.from(pending.shift() ?? "") },
      ),
  };
}

async function readAll(remaining: AsyncIterator<Buffer>): Promise<Buffer[]> {
  const parts: Buffer[] = [];
  for (
    let next = await remaining.next();
    next.done !== true;
    next = await remaining.next()
  ) {
    parts.push(next.value);
  }
  return parts;
}

test("what is read for the model goes on as one copy of the guest's chunks in slices of 64 KiB, and the rest of the body follows", async () => {
  const head = '{"messages":"';
  const chunks = [
    ...Array.from({ length: head.length }, (_, index) => head.charAt(index)),
    "a".repeat(150_000),
    '","model":"m"',
    "}",
  ];
  const { body, model } = await readModel(
    chunksOf(chunks),
    undefined,
    undefined,
    1_048_576,
  );
  assert.equal(model, "m");
  assert.equal(body.buffered.length, 0);
  const parts = await readAll(body.remaining);
  assert.deepEqual(
    parts.map(({ length }) => length),
    [65_536, 65_536, 18_954, 1],
  );
  assert.equal(Buffer.concat(parts).toString(), chunks.join(""));
});

test("the read for the model ends at its deadline, and the chunk that it was waiting for still reaches the body", async () => {
  const held = signal();
  let reads = 0;
  const remaining: AsyncIterator<Buffer> = {
    next: async () => {
      reads += 1;
      if (reads === 1) {
        return { done: false, value: Buffer.from('{"messages":[') };
      }
      if (reads === 2) {
        await held.promise;
        return { done: false, value: Buffer.from('],"model":"m"}') };
      }
      return { done: true, value: undefined };
    },
  };
  const { body, model } = await within(
    "the deadline",
    readModel(remaining, undefined, 20),
  );
  assert.equal(model, null);
  assert.equal(reads, 2);
  held.resolve();
  const parts = await readAll(body.remaining);
  assert.deepEqual(parts.map(String), ['{"messages":[', '],"model":"m"}']);
  assert.equal(reads, 3);
});

test("the read for the model scans no further than its limit, and the chunk that passes the limit goes on whole", async () => {
  const text = '{"a":1,"model":"m"}';
  for (const [limit, expected] of [
    [17, null],
    [18, "m"],
  ] as const) {
    const { body, model } = await readModel(
      chunksOf([text, "!"]),
      undefined,
      undefined,
      limit,
    );
    assert.equal(model, expected, String(limit));
    assert.equal(
      Buffer.concat(await readAll(body.remaining)).toString(),
      `${text}!`,
    );
  }
});

test("a GitHub refusal that leaves the upload unread closes the guest's connection", async () => {
  const { socket, listener } = await startGateway();
  const connections = countConnections(listener);
  const agent = keepAliveAgent();
  const refused = await within(
    "the refusal",
    send(
      socket,
      "POST",
      "/shields/dotfiles.git/git-receive-pack?x=1",
      largeBody,
      "github.com",
      {},
      agent,
    ),
  );
  assert.equal(refused.status, 403);
  assert.equal(refused.headers.connection, "close");
  const next = await within(
    "the next request",
    send(
      socket,
      "GET",
      "/shields/dotfiles.git/info/refs?service=git-upload-pack",
      Buffer.alloc(0),
      "github.com",
      {},
      agent,
    ),
  );
  assert.equal(next.status, 200);
  assert.equal(connections.count(), 2);
});

test("a refusal answers a request that announced a body it never sent, with or without Expect: 100-continue, and closes the connection", async () => {
  const { socket } = await startGateway();
  for (const extra of ["", "expect: 100-continue\r\n"]) {
    const reply = await exchange(
      socket,
      claudeName,
      `POST /v1/messages HTTP/1.1\r\nhost: ${claudeName}\r\nauthorization: Bearer not-cog\r\ncontent-length: 1000000\r\n${extra}\r\n`,
    );
    assert.match(reply, /HTTP\/1\.1 403 /, extra);
    assert.match(reply, /\r\nconnection: close\r\n/i, extra);
  }
});

test("a refusal of a request with no body, or of one whose body was read to its end, keeps the connection", async () => {
  const { socket, listener } = await startGateway();
  const connections = countConnections(listener);
  for (const [name, host, method, target, body] of [
    ["a GET", claudeName, "GET", "/v1/messages", ""],
    ["a query", "api.github.com", "POST", "/graphql", "not json"],
  ] as const) {
    const agent = keepAliveAgent();
    for (let round = 0; round < 2; round += 1) {
      const refused = await within(
        `the refusal of ${name}`,
        send(
          socket,
          method,
          target,
          Buffer.from(body),
          host,
          {
            authorization: "Bearer not-cog",
          },
          agent,
        ),
      );
      assert.equal(refused.status, 403, name);
      assert.notEqual(refused.headers.connection, "close", name);
    }
  }
  assert.equal(connections.count(), 2);
});

test("a refusal that leaves a pipelined request behind answers only the refused one, and closes the connection", async () => {
  const { socket } = await startGateway();
  const second = `GET /v1/models HTTP/1.1\r\nhost: ${claudeName}\r\nconnection: close\r\n\r\n`;
  const reply = await exchange(
    socket,
    claudeName,
    `POST /v1/messages HTTP/1.1\r\nhost: ${claudeName}\r\nauthorization: Bearer not-cog\r\ncontent-length: 2\r\n\r\n{}${second}`,
  );
  assert.match(reply, /^HTTP\/1\.1 403 /);
  assert.equal(reply.match(/^HTTP\/1\.1 /gm)?.length, 1);
});

function requestFireworksKey(
  adminSocket: string,
  method = "GET",
): Promise<{ status: number; type: unknown; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath: adminSocket,
        path: "/fireworks-key",
        method,
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            type: response.headers["content-type"],
            text: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    request.once("error", reject);
    request.end();
  });
}

test("GET /fireworks-key answers for the key file as the daemon sees it at that moment, and never shows the key", async () => {
  const stderr = captureStderr();
  const { root, file } = await startFireworks(null);
  const adminSocket = path.join(root, "admin.sock");
  const ask = async (): Promise<unknown> => {
    const answer = await requestFireworksKey(adminSocket);
    assert.equal(answer.status, 200);
    assert.equal(answer.type, "application/json");
    noKeys(answer.text);
    return JSON.parse(answer.text);
  };
  assert.deepEqual(await ask(), { state: "missing", reason: null });
  symlinkSync(`${file}.nowhere`, file);
  assert.deepEqual(await ask(), {
    state: "unusable",
    reason: "is not a regular file",
  });
  rmSync(file);
  writeFileSync(file, `${keys.one} ${keys.two}\n`);
  assert.deepEqual(await ask(), {
    state: "unusable",
    reason: "holds more than one word",
  });
  writeFileSync(file, `${keys.one}\r\n`);
  assert.deepEqual(await ask(), { state: "usable", reason: null });
  rmSync(file);
  mkdirSync(file);
  assert.deepEqual(await ask(), {
    state: "unusable",
    reason: "is not a regular file",
  });
  assert.deepEqual(stderr, []);
});

test("GET /fireworks-key answers missing when no key file is configured, and 404 to other methods", async () => {
  const stub = await startModelStub();
  const { root } = await startGateway({ models: { anthropic: stub.origin } });
  const adminSocket = path.join(root, "admin.sock");
  const answer = await requestFireworksKey(adminSocket);
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.text), { state: "missing", reason: null });
  assert.equal((await requestFireworksKey(adminSocket, "POST")).status, 404);
});

const macKey = "k".repeat(43);
const otherKey = "j".repeat(43);

function noProxyKeys(...shown: unknown[]): void {
  const text = shown
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join("\n");
  for (const secret of [macKey, otherKey]) {
    assert.ok(!text.includes(secret), "a proxy key is shown");
    assert.ok(
      !text.includes(Buffer.from(`cog:${secret}`).toString("base64")),
      "a proxy credential is shown",
    );
  }
}

function listenOn(port: number): Promise<Server> {
  const server = createNetServer();
  defer(async () => {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "::1", port, ipv6Only: true }, () => {
      resolve(server);
    });
  });
}

async function freePort(): Promise<number> {
  const server = await listenOn(0);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  return address.port;
}

function writeProxyFile(file: string, content: string, mode = 0o600): void {
  writeFileSync(file, content);
  chmodSync(file, mode);
}

interface ProxiedOptions {
  mac?: boolean;
  // undefined is a usable file, null is none.
  file?: string | null;
  mode?: number;
  port?: number;
  grace?: number;
  respond?: Parameters<typeof startModelStub>[0];
}

async function startProxied(options: ProxiedOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "cog-proxy-"));
  defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const stderr = captureStderr();
  const state = new State(path.join(root, "state"));
  defer(() => {
    if (state.db.isOpen) {
      state.close();
    }
  });
  const secrets = path.join(root, "secrets");
  mkdirSync(secrets);
  const certificates = ensureCertificates(path.join(root, "certs"));
  const port = options.port ?? (await freePort());
  const proxyFile = path.join(secrets, "proxy-url");
  if (options.file !== null) {
    writeProxyFile(
      proxyFile,
      options.file ?? proxyUrl(new Secret(macKey), port),
      options.mode,
    );
  }
  const poolDirectory = path.join(root, "claude-pool");
  writePool(poolDirectory, { alpha: tokens.alpha });
  const anthropic = await startModelStub(options.respond);
  const provider = await startModelStub();
  const github = await startModelStub();
  const fireworksFile = keyFile(`${keys.one}\n`);
  const received: Buffer[] = [];
  const blind = rawUpstream((socket) => {
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      socket.write(chunk);
    });
  });
  defer(async () => {
    blind.closeAllConnections();
    await new Promise<void>((resolve) => {
      blind.close(() => {
        resolve();
      });
    });
  });
  await new Promise<void>((resolve) => {
    blind.listen(0, "127.0.0.1", resolve);
  });
  const blindAddress = blind.address();
  assert.ok(blindAddress && typeof blindAddress !== "string");
  const hosts: string[] = [];
  const work = state.register(
    "lima:work",
    path.join(root, "work.sock"),
    "tester",
  );
  const mac =
    options.mac === false
      ? null
      : state.register(macInstance, path.join(root, "mac.sock"), "tester");
  const adminSocket = path.join(root, "admin.sock");
  const gateway = new Gateway(state, new AppAuth(secrets), {
    cert: certificates.cert,
    key: certificates.key,
    adminSocket,
    webUpstream: github.origin,
    apiUpstream: github.origin,
    pool: poolDirectory,
    anthropicUpstream: anthropic.origin,
    fireworksUpstream: provider.origin,
    fireworksKeyFile: fireworksFile,
    proxyFile,
    proxyPort: port,
    proxyConnect: (host) => {
      hosts.push(host);
      return connect({ host: "127.0.0.1", port: blindAddress.port });
    },
    ...(options.grace === undefined ? {} : { proxyGrace: options.grace }),
  });
  defer(() => gateway.stop());
  await gateway.start();
  return {
    root,
    port,
    proxyFile,
    adminSocket,
    state,
    gateway,
    work,
    mac,
    anthropic,
    provider,
    github,
    fireworksFile,
    ca: readFileSync(certificates.ca),
    stderr,
    blind: { received, hosts },
    notices: (): string[] =>
      stderr.filter((line) => line.startsWith("cog: Mac proxy unavailable")),
  };
}

type Proxied = Awaited<ReturnType<typeof startProxied>>;

function proxyAuthorization(key: string): string {
  return `Basic ${Buffer.from(`cog:${key}`).toString("base64")}`;
}

async function connectThrough(
  port: number,
  { key = macKey, target = `${claudeName}:443` } = {},
): Promise<{ socket: Socket; status: number; head: string; rest: Buffer }> {
  const socket = connect({ host: "::1", port });
  defer(() => {
    socket.destroy();
  });
  socket.write(
    `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${proxyAuthorization(key)}\r\n\r\n`,
  );
  let buffered: Buffer = Buffer.alloc(0);
  const ended = signal();
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.includes("\r\n\r\n")) {
      ended.resolve();
    }
  };
  socket.on("data", onData);
  socket.once("close", ended.resolve);
  await within("the proxy to answer", ended.promise);
  socket.off("data", onData);
  socket.pause();
  const split = buffered.indexOf("\r\n\r\n");
  const head = buffered
    .subarray(0, split === -1 ? undefined : split)
    .toString();
  return {
    socket,
    status: Number(head.split(" ", 3)[1]),
    head,
    rest: split === -1 ? Buffer.alloc(0) : buffered.subarray(split + 4),
  };
}

async function secure(
  p: Proxied,
  tunnel: Socket,
  servername = claudeName,
): Promise<TLSSocket> {
  const client = tlsConnect({ socket: tunnel, ca: p.ca, servername });
  defer(() => {
    client.destroy();
  });
  await within("the handshake", once(client, "secureConnect"));
  return client;
}

async function intercepted(p: Proxied, key = macKey): Promise<TLSSocket> {
  const tunnel = await connectThrough(p.port, { key });
  assert.equal(tunnel.status, 200);
  assert.equal(tunnel.rest.length, 0);
  return secure(p, tunnel.socket);
}

async function requestOver(socket: Socket, request: string): Promise<string> {
  const chunks: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  const closed = once(socket, "close");
  socket.write(request);
  await within("the connection to close", closed);
  return Buffer.concat(chunks).toString();
}

async function healthOn(socket: Socket): Promise<void> {
  let seen = "";
  const answered = signal();
  const onData = (chunk: Buffer): void => {
    seen += chunk.toString();
    if (seen.includes("cog ready\n") && seen.endsWith("0\r\n\r\n")) {
      answered.resolve();
    }
  };
  socket.on("data", onData);
  socket.write(`GET /__cog__/health HTTP/1.1\r\nhost: ${claudeName}\r\n\r\n`);
  await within("the health answer", answered.promise);
  socket.off("data", onData);
  assert.match(seen, /^HTTP\/1\.1 200 /);
}

function closing(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) {
      resolve();
    } else {
      socket.once("close", () => {
        resolve();
      });
    }
  });
}

function connectCode(port: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const socket = connect({ host: "::1", port });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      resolve(error.code);
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(undefined);
    });
  });
}

interface AdminAnswer {
  status: number;
  type: unknown;
  text: string;
}

function requestAdmin(
  adminSocket: string,
  route: string,
  method = "GET",
): Promise<AdminAnswer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { socketPath: adminSocket, path: route, method, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            type: response.headers["content-type"],
            text: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    request.once("error", reject);
    request.end();
  });
}

async function proxyState(p: Proxied): Promise<unknown> {
  const answer = await requestAdmin(p.adminSocket, "/proxy");
  assert.equal(answer.status, 200);
  assert.equal(answer.type, "application/json");
  noProxyKeys(answer.text);
  return JSON.parse(answer.text);
}

async function syncOk(p: Proxied): Promise<void> {
  assert.equal(await requestSync(p.adminSocket), 200);
}

test("the Mac's instance is answered the pool path through its tunnel, with no audit row", async () => {
  const p = await startProxied();
  assert.ok(p.mac);
  const rows = p.state.logs(p.mac.id).length;
  const reply = await requestOver(
    await intercepted(p),
    `GET /__cog__/pool HTTP/1.1\r\nhost: ${claudeName}\r\nconnection: close\r\n\r\n`,
  );
  assert.match(reply, /^HTTP\/1\.1 200 /);
  assert.match(reply, /"state":"usable"/);
  assert.match(reply, /"current":"alpha"/);
  assert.equal(p.state.logs(p.mac.id).length, rows);
  assert.equal(p.anthropic.requests.length, 0);
  noSecrets(reply);
});

test("a model request through the Mac's proxy reaches the stub with a pooled token, and is audited to the mac instance", async () => {
  const p = await startProxied();
  assert.ok(p.mac);
  const health = await requestOver(
    await intercepted(p),
    `GET /__cog__/health HTTP/1.1\r\nhost: ${claudeName}\r\nconnection: close\r\n\r\n`,
  );
  assert.match(health, /^HTTP\/1\.1 200 /);
  assert.ok(health.includes("\r\ncog ready\n\r\n"));
  const body = '{"model":"made-up"}';
  const reply = await requestOver(
    await intercepted(p),
    `POST /v1/messages HTTP/1.1\r\nhost: ${claudeName}\r\nauthorization: Bearer cog\r\ncontent-type: application/json\r\ncontent-length: ${String(body.length)}\r\nconnection: close\r\n\r\n${body}`,
  );
  assert.match(reply, /^HTTP\/1\.1 200 /);
  assert.ok(reply.includes('{"ok":true}'));
  assert.equal(p.anthropic.requests.length, 1);
  const forwarded = lastRequest(p.anthropic);
  assert.equal(forwarded.url, "/v1/messages");
  assert.equal(forwarded.headers.authorization, `Bearer ${tokens.alpha}`);
  assert.equal(forwarded.body.toString(), body);
  const model = p.state
    .logs(p.mac.id)
    .filter((row) => row.operation === "model.claude");
  assert.deepEqual(
    model.map(({ allowed, reason }) => ({ allowed, reason })),
    [{ allowed: true, reason: "pool account alpha" }],
  );
  assert.deepEqual(p.state.logs(p.work.id), []);
  noSecrets(health, reply);
  noProxyKeys(health, reply, p.stderr);
});

test.each([
  ["api.fireworks.ai", "POST", "/v1/messages", { authorization: "Bearer cog" }],
  [
    "chatgpt.com",
    "POST",
    "/backend-api/codex/responses",
    { authorization: `Bearer ${codexPlaceholderCredential}` },
  ],
  [
    "github.com",
    "GET",
    "/shields/dotfiles.git/info/refs?service=git-upload-pack",
    {},
  ],
  ["api.github.com", "GET", "/user", {}],
] as const)(
  "a request for %s inside the Mac's tunnel is refused with 403 and reaches no upstream",
  async (host, method, target, headers) => {
    const p = await startProxied();
    assert.ok(p.mac);
    const tunnel = await connectThrough(p.port);
    assert.equal(tunnel.status, 200);
    const reply = await requestOver(
      await secure(p, tunnel.socket, host),
      `${method} ${target} HTTP/1.1\r\nhost: ${host}\r\n${Object.entries(
        headers,
      )
        .map(([name, value]) => `${name}: ${value}\r\n`)
        .join("")}content-length: 0\r\nconnection: close\r\n\r\n`,
    );
    assert.match(reply, /^HTTP\/1\.1 403 /);
    assert.equal(p.provider.requests.length, 0);
    assert.equal(p.github.requests.length, 0);
    assert.equal(p.anthropic.requests.length, 0);
    assert.deepEqual(
      p.state
        .logs(p.mac.id)
        .filter((row) => row.operation === "model.fireworks"),
      [],
    );
    assert.deepEqual(
      p.state.logs(p.mac.id).map((row) => [row.method, row.path]),
      [[method, target.split("?", 1)[0]]],
    );
    noProxyKeys(reply, p.stderr);
    noKeys(reply, p.stderr);
  },
);

test("the Fireworks key file is not read for a request inside the Mac's tunnel, and a lima instance on its own socket still gets Fireworks", async () => {
  const p = await startProxied();
  rmSync(p.fireworksFile);
  writeFileSync(p.fireworksFile, `${keys.one} ${keys.two}\n`);
  const refused = await requestOver(
    await secure(p, (await connectThrough(p.port)).socket, fireworksName),
    `POST /v1/messages HTTP/1.1\r\nhost: ${fireworksName}\r\nauthorization: Bearer cog\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`,
  );
  assert.match(refused, /^HTTP\/1\.1 403 /);
  writeFileSync(p.fireworksFile, `${keys.one}\n`);
  const reply = await fireworks(
    p.work.socket,
    "POST",
    "/inference/v1/messages",
    poolHeaders,
    "{}",
  );
  assert.equal(reply.status, 200);
  assert.equal(p.provider.requests.length, 1);
  assert.equal(
    lastRequest(p.provider).headers.authorization,
    `Bearer ${keys.one}`,
  );
});

test("a blind tunnel through the proxy carries bytes untouched and writes no audit row", async () => {
  const p = await startProxied();
  assert.ok(p.mac);
  const tunnel = await connectThrough(p.port, { target: "example.com:443" });
  assert.equal(tunnel.status, 200);
  const bytes = Buffer.from(
    Array.from({ length: 4096 }, (_, i) => (i * 7 + 3) & 255),
  );
  const echoed: Buffer[] = [];
  const complete = signal();
  tunnel.socket.on("data", (chunk: Buffer) => {
    echoed.push(chunk);
    if (Buffer.concat(echoed).length >= bytes.length) {
      complete.resolve();
    }
  });
  tunnel.socket.resume();
  tunnel.socket.write(bytes);
  await within("the echo", complete.promise);
  assert.ok(Buffer.concat(echoed).equals(bytes));
  assert.ok(Buffer.concat(p.blind.received).equals(bytes));
  assert.deepEqual(p.blind.hosts, ["example.com"]);
  assert.deepEqual(p.state.logs(p.mac.id), []);
  assert.deepEqual(p.state.logs(p.work.id), []);
  assert.equal(p.anthropic.requests.length, 0);
  noProxyKeys(p.stderr);
});

const proxyCases: {
  name: string;
  options: (port: number) => ProxiedOptions;
  state: "off" | "unusable";
  reason: string | ((port: number) => string) | null;
}[] = [
  {
    name: "no file and no mac",
    options: () => ({ mac: false, file: null }),
    state: "off",
    reason: null,
  },
  {
    name: "a file but no mac",
    options: () => ({ mac: false }),
    state: "unusable",
    reason: "the Mac is not registered",
  },
  {
    name: "a mac but no file",
    options: () => ({ file: null }),
    state: "unusable",
    reason: "the proxy URL file is missing",
  },
  {
    name: "a malformed file",
    options: () => ({ file: proxyUrl(new Secret(macKey), 1) }),
    state: "unusable",
    reason: "the proxy URL file does not hold a proxy URL that this cog wrote",
  },
  {
    name: "a file open to other users",
    options: () => ({ mode: 0o644 }),
    state: "unusable",
    reason: "the proxy URL file is open to other users",
  },
];

test.each(proxyCases)(
  "GET /proxy answers $state for $name, writes one notice for it however many syncs follow, and never fails a sync or a lima listener",
  async ({ options, state, reason }) => {
    const p = await startProxied(options(0));
    const expected = typeof reason === "function" ? reason(p.port) : reason;
    assert.deepEqual(await proxyState(p), { state, reason: expected });
    await syncOk(p);
    await syncOk(p);
    assert.deepEqual(
      p.notices(),
      expected === null ? [] : [`cog: Mac proxy unavailable: ${expected}\n`],
    );
    assert.equal(await connectCode(p.port), "ECONNREFUSED");
    const health = await claude(p.work.socket, "GET", "/__cog__/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.toString(), "cog ready\n");
    noProxyKeys(p.stderr);
  },
);

test("GET /proxy answers listening for a usable file and a registered mac, and 404 to other methods", async () => {
  const p = await startProxied();
  assert.deepEqual(await proxyState(p), { state: "listening", reason: null });
  assert.deepEqual(p.notices(), []);
  assert.equal(
    (await requestAdmin(p.adminSocket, "/proxy", "POST")).status,
    404,
  );
});

test("a port that another listener holds is reported with its number and EADDRINUSE, once, and is taken at the first sync after it is freed", async () => {
  const port = await freePort();
  const holder = await listenOn(port);
  const p = await startProxied({ port });
  const busy = `cannot listen on [::1]:${String(port)} (EADDRINUSE)`;
  assert.deepEqual(await proxyState(p), { state: "unusable", reason: busy });
  await syncOk(p);
  await syncOk(p);
  assert.deepEqual(p.notices(), [`cog: Mac proxy unavailable: ${busy}\n`]);
  const health = await claude(p.work.socket, "GET", "/__cog__/health");
  assert.equal(health.status, 200);
  await new Promise<void>((resolve) => {
    holder.close(() => {
      resolve();
    });
  });
  await syncOk(p);
  assert.deepEqual(await proxyState(p), { state: "listening", reason: null });
  const tunnel = await connectThrough(p.port);
  assert.equal(tunnel.status, 200);
  assert.equal(p.notices().length, 1);
  rmSync(p.proxyFile);
  await syncOk(p);
  assert.deepEqual(p.notices(), [
    `cog: Mac proxy unavailable: ${busy}\n`,
    "cog: Mac proxy unavailable: the proxy URL file is missing\n",
  ]);
  noProxyKeys(p.stderr);
});

test("the periodic refresh starts the listener once the port that was held is free", async () => {
  const intervals = mockIntervals();
  const port = await freePort();
  const holder = await listenOn(port);
  const p = await startProxied({ port });
  assert.deepEqual(await proxyState(p), {
    state: "unusable",
    reason: `cannot listen on [::1]:${String(port)} (EADDRINUSE)`,
  });
  await new Promise<void>((resolve) => {
    holder.close(() => {
      resolve();
    });
  });
  intervals.tick(60_000);
  await within(
    "the periodic refresh to start the listener",
    (async () => {
      while (
        JSON.stringify(await proxyState(p)) !==
        JSON.stringify({ state: "listening", reason: null })
      ) {
        await nextTurn();
      }
    })(),
  );
});

test("a proxy URL file that appears after the start makes the listener start at the next sync", async () => {
  const p = await startProxied({ file: null });
  assert.equal(await connectCode(p.port), "ECONNREFUSED");
  writeProxyFile(p.proxyFile, proxyUrl(new Secret(macKey), p.port));
  await syncOk(p);
  assert.deepEqual(await proxyState(p), { state: "listening", reason: null });
  await healthOn(await intercepted(p));
  assert.equal(p.notices().length, 1);
});

test("a sync that changes nothing about the proxy keeps an open tunnel working and the listener unrestarted", async () => {
  const p = await startProxied();
  const tunnel = await intercepted(p);
  await healthOn(tunnel);
  p.state.register("lima:extra", path.join(p.root, "extra.sock"), "tester");
  await syncOk(p);
  await syncOk(p);
  assert.equal(tunnel.destroyed, false);
  await healthOn(tunnel);
  await healthOn(await intercepted(p));
  assert.deepEqual(p.notices(), []);
});

const closers: {
  name: string;
  act: (p: Proxied) => void;
  reason: string | null;
}[] = [
  {
    name: "a removed file",
    act: (p) => {
      rmSync(p.proxyFile);
    },
    reason: "the proxy URL file is missing",
  },
  {
    name: "a changed key",
    act: (p) => {
      writeProxyFile(p.proxyFile, proxyUrl(new Secret(otherKey), p.port));
    },
    reason: null,
  },
  {
    name: "a disabled mac instance",
    act: (p) => {
      p.state.disable(macInstance, "tester");
    },
    reason: "the Mac is not registered",
  },
];

test.each(closers)(
  "$name at the next sync closes the listener and every open tunnel",
  async ({ act, reason }) => {
    const p = await startProxied();
    const inside = await intercepted(p);
    await healthOn(inside);
    const blind = await connectThrough(p.port, { target: "example.com:443" });
    assert.equal(blind.status, 200);
    const gone = Promise.all([closing(inside), closing(blind.socket)]);
    act(p);
    await syncOk(p);
    await within("both tunnels to close", gone);
    if (reason === null) {
      assert.deepEqual(await proxyState(p), {
        state: "listening",
        reason: null,
      });
      const old = await connectThrough(p.port);
      assert.equal(old.status, 407);
      assert.match(old.head, /^HTTP\/1\.1 407 /);
      const fresh = await connectThrough(p.port, { key: otherKey });
      assert.equal(fresh.status, 200);
      await healthOn(await secure(p, fresh.socket));
    } else {
      assert.deepEqual(await proxyState(p), { state: "unusable", reason });
      assert.equal(await connectCode(p.port), "ECONNREFUSED");
    }
    noProxyKeys(p.stderr);
  },
);

test("a sync whose refresh fails for another instance still closes the proxy of a disabled Mac", async () => {
  const p = await startProxied();
  const open = await connectThrough(p.port);
  assert.equal(open.status, 200);
  p.state.disable(macInstance, "tester");
  p.state.register(
    "lima:broken",
    path.join(p.root, "missing", "broken.sock"),
    "tester",
  );
  assert.equal(await requestSync(p.adminSocket), 503);
  await within("the tunnel to close", closing(open.socket));
  assert.equal(await connectCode(p.port), "ECONNREFUSED");
  assert.deepEqual(await proxyState(p), {
    state: "unusable",
    reason: "the Mac is not registered",
  });
});

async function stopWithin(p: Proxied): Promise<void> {
  await within("stop() to finish", p.gateway.stop());
  assert.equal(await connectCode(p.port), "ECONNREFUSED");
}

test("stop() finishes with an idle intercepted tunnel open", async () => {
  const p = await startProxied();
  const tunnel = await intercepted(p);
  await healthOn(tunnel);
  await stopWithin(p);
  await within("the tunnel to close", closing(tunnel));
});

test("stop() finishes with a blind tunnel open, and destroys it", async () => {
  const p = await startProxied();
  const blind = await connectThrough(p.port, { target: "example.com:443" });
  assert.equal(blind.status, 200);
  await stopWithin(p);
  await within("the tunnel to close", closing(blind.socket));
});

test.each([
  ["keep-alive", ""],
  ["Connection: close", "connection: close\r\n"],
] as const)(
  "a model request in flight through the proxy when stop() is called still gets its complete answer (%s)",
  async (_, connection) => {
    const release = signal();
    const p = await startProxied({
      respond: (_request, response) => {
        void release.promise.then(() => {
          response
            .writeHead(200, { "content-type": "application/json" })
            .end('{"ok":true}');
        });
      },
    });
    const tunnel = await intercepted(p);
    const blind = await connectThrough(p.port, { target: "example.com:443" });
    assert.equal(blind.status, 200);
    const reply = requestOver(
      tunnel,
      `POST /v1/messages HTTP/1.1\r\nhost: ${claudeName}\r\nauthorization: Bearer cog\r\ncontent-length: 2\r\n${connection}\r\n{}`,
    );
    await within("the request to arrive", p.anthropic.firstChunk);
    const stopping = p.gateway.stop();
    await within("the blind tunnel to close", closing(blind.socket));
    assert.equal(await connectCode(p.port), "ECONNREFUSED");
    release.resolve();
    const answer = await within("the answer", reply);
    assert.match(answer, /^HTTP\/1\.1 200 /);
    assert.ok(answer.includes('{"ok":true}'));
    assert.ok(answer.endsWith("0\r\n\r\n"));
    await within("stop() to finish", stopping);
    assert.equal(await connectCode(p.port), "ECONNREFUSED");
  },
);

test("a tunnel to the mac socket that never sends a byte holds stop() back for no longer than proxyGrace", async () => {
  const p = await startProxied({ grace: 200 });
  const tunnel = await connectThrough(p.port);
  assert.equal(tunnel.status, 200);
  const started = Date.now();
  await stopWithin(p);
  assert.ok(Date.now() - started < 1500, "stop() waited for the default grace");
  await within("the tunnel to close", closing(tunnel.socket));
});

function stubAdmin(reply: { status?: number; body: string }): Control {
  const root = mkdtempSync("/tmp/cog-");
  defer(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const admin = path.join(root, "a.sock");
  const server = createServer((request, response) => {
    response
      .writeHead(request.url === "/proxy" ? (reply.status ?? 200) : 404)
      .end(reply.body);
  });
  server.listen(admin);
  defer(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  const control = new Control(
    {
      state: path.join(root, "state"),
      sockets: path.join(root, "sock"),
      secrets: path.join(root, "secrets"),
      admin,
      pool: path.join(root, "pool"),
      codexPool: path.join(root, "codex-pool"),
      proxy: path.join(root, "proxy-url"),
      proxyCa: path.join(root, "ca.pem"),
    },
    { actor: "tester" },
  );
  defer(() => {
    control.close();
  });
  return control;
}

test("Control.proxy returns the three answers of the daemon", async () => {
  for (const answer of [
    { state: "off", reason: null },
    { state: "listening", reason: null },
    { state: "unusable", reason: "the Mac is not registered" },
  ]) {
    const control = stubAdmin({ body: JSON.stringify(answer) });
    assert.deepEqual(await control.proxy(), answer);
  }
});

test("Control.proxy reads what a running gateway answers", async () => {
  const p = await startProxied({ file: null });
  const control = new Control(
    {
      state: path.join(p.root, "state"),
      sockets: path.join(p.root, "sock"),
      secrets: path.join(p.root, "secrets"),
      admin: p.adminSocket,
      pool: path.join(p.root, "claude-pool"),
      codexPool: path.join(p.root, "codex-pool"),
      proxy: p.proxyFile,
      proxyCa: path.join(p.root, "ca.pem"),
    },
    { actor: "tester" },
  );
  defer(() => {
    control.close();
  });
  assert.deepEqual(await control.proxy(), {
    state: "unusable",
    reason: "the proxy URL file is missing",
  });
  writeProxyFile(p.proxyFile, proxyUrl(new Secret(macKey), p.port));
  await control.sync();
  assert.deepEqual(await control.proxy(), { state: "listening", reason: null });
});

test("Control.proxy says that an older daemon needs ./install.sh, and fails when the daemon refuses", async () => {
  await assert.rejects(
    stubAdmin({ status: 404, body: "" }).proxy(),
    /the running gateway is older than this cog; run \.\/install\.sh/,
  );
  await assert.rejects(
    stubAdmin({ status: 503, body: "" }).proxy(),
    /gateway administration failed/,
  );
});

test.each([
  ["text", "not json", /invalid JSON/],
  ["an array", "[]", /invalid proxy state/],
  ["null", "null", /invalid proxy state/],
  [
    "an unknown state",
    JSON.stringify({ state: "broken", reason: null }),
    /invalid proxy state/,
  ],
  [
    "a reason with off",
    JSON.stringify({ state: "off", reason: "x" }),
    /invalid proxy reason/,
  ],
  [
    "a reason with listening",
    JSON.stringify({ state: "listening", reason: "x" }),
    /invalid proxy reason/,
  ],
  [
    "unusable without a reason",
    JSON.stringify({ state: "unusable", reason: null }),
    /invalid proxy reason/,
  ],
  [
    "unusable with an empty reason",
    JSON.stringify({ state: "unusable", reason: "" }),
    /invalid proxy reason/,
  ],
  [
    "an oversized answer",
    JSON.stringify({ state: "unusable", reason: "x".repeat(5000) }),
    /answer too big/,
  ],
] as const)(
  "Control.proxy rejects an answer with %s",
  async (_, body, message) => {
    await assert.rejects(stubAdmin({ body }).proxy(), message);
  },
);

const codexName = "chatgpt.com";
const codexSecrets = {
  access: "cdx-made-up-access",
  refresh: "cdx-made-up-refresh",
  accountId: "cdx-made-up-id",
  renewed: "cdx-made-up-renewed",
  renewedRefresh: "cdx-made-up-renewed-refresh",
} as const;
const codexPlaceholder = `Bearer ${codexPlaceholderCredential}`;
const codexNotLentMessage =
  "cog gateway: the Codex login is lent only to the endpoints that Codex uses";

function codexRecord(
  directory: string,
  name: string,
  fields: Record<string, unknown> = {},
  mode = 0o600,
): void {
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o700);
  const file = path.join(directory, `${name}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      account_id: codexSecrets.accountId,
      access_token: codexSecrets.access,
      refresh_token: codexSecrets.refresh,
      ...fields,
    }),
  );
  chmodSync(file, mode);
}

function noCodexSecrets(...shown: unknown[]): void {
  const text = shown
    .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
    .join("\n");
  for (const secret of Object.values(codexSecrets)) {
    assert.ok(!text.includes(secret), "a Codex secret is shown");
  }
}

function codexBody(reply: ModelReply): { message: string; type: string } {
  const body = JSON.parse(reply.body.toString()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), ["error"]);
  const error = body.error as Record<string, unknown>;
  assert.deepEqual(Object.keys(error).toSorted(compareCodeUnits), [
    "message",
    "type",
  ]);
  return error as { message: string; type: string };
}

function codex(
  socket: string,
  method: string,
  target: string,
  headers: Record<string, string | string[]> = {},
  body?: Buffer | string,
): Promise<ModelReply> {
  return modelClient(
    socket,
    method,
    target,
    { host: codexName, ...headers },
    body,
  ).response;
}

interface TokenEndpoint {
  origin: string;
  requests: { body: Record<string, unknown>; headers: IncomingHttpHeaders }[];
  arrived: Promise<undefined>;
}

async function startTokenEndpoint(
  status = 200,
  hold?: Promise<unknown>,
): Promise<TokenEndpoint> {
  const requests: TokenEndpoint["requests"] = [];
  const arrived = signal();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.once("end", () => {
      requests.push({
        body: JSON.parse(Buffer.concat(chunks).toString()) as Record<
          string,
          unknown
        >,
        headers: request.headers,
      });
      arrived.resolve();
      const reply = (): void => {
        response.writeHead(status, { "content-type": "application/json" }).end(
          JSON.stringify({
            access_token: codexSecrets.renewed,
            refresh_token: codexSecrets.renewedRefresh,
            id_token: "cdx-made-up-id-token",
            expires_in: 864_000,
          }),
        );
      };
      if (hold === undefined) {
        reply();
      } else {
        void hold.then(reply);
      }
    });
  });
  defer(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    origin: `http://127.0.0.1:${String(address.port)}/`,
    requests,
    arrived: arrived.promise,
  };
}

async function startCodex(
  options: {
    respond?: Parameters<typeof startModelStub>[0];
    record?: Record<string, unknown> | null;
    directory?: (directory: string) => void;
    revokeStatus?: number;
    hold?: Promise<unknown>;
  } = {},
): Promise<
  Awaited<ReturnType<typeof startGateway>> & {
    provider: ModelStub;
    anthropic: ModelStub;
    endpoint: TokenEndpoint;
    revoke: TokenEndpoint;
    codexDirectory: string;
  }
> {
  const provider = await startModelStub(options.respond);
  const anthropic = await startModelStub();
  const endpoint = await startTokenEndpoint(200, options.hold);
  const revoke = await startTokenEndpoint(options.revokeStatus);
  const directory = path.join(
    mkdtempSync(path.join(tmpdir(), "cog-codex-pool-")),
    "codex-pool",
  );
  defer(() => {
    rmSync(path.dirname(directory), { recursive: true, force: true });
  });
  if (options.directory !== undefined) {
    options.directory(directory);
  } else if (options.record !== null) {
    codexRecord(directory, "alpha", options.record);
  }
  const started = await startGateway({
    models: {
      anthropic: anthropic.origin,
      codex: provider.origin,
      codexPool: directory,
      codexTokenEndpoint: endpoint.origin,
      codexRevokeEndpoint: revoke.origin,
    },
  });
  return {
    ...started,
    provider,
    anthropic,
    endpoint,
    revoke,
    codexDirectory: directory,
  };
}

test("the Codex placeholder becomes the login in the Authorization line's place and the account header follows it, and the rest goes as sent", async () => {
  const { socket, instance, state, provider, anthropic } = await startCodex();
  const stderr = captureStderr();
  const audit = recordFinishes(state);
  const reply = await exchange(
    socket,
    codexName,
    "POST /backend-api/codex/responses?client_version=0.172.0 HTTP/1.1\r\n" +
      "Host: chatgpt.com\r\n" +
      "X-Dup: one\r\n" +
      `aUtHoRiZaTiOn: ${codexPlaceholder}\r\n` +
      "x-dup: two\r\n" +
      "Cookie: session=guest\r\n" +
      "Originator: codex_cli_rs\r\n" +
      "Connection: close, TE\r\n" +
      "TE: trailers\r\n" +
      'Content-Length: 11\r\n\r\n{"a":"%2e"}',
  );
  assert.equal(statusOf(reply), 200);
  assert.equal(anthropic.requests.length, 0);
  const [seen] = provider.requests;
  assert.ok(seen);
  assert.equal(seen.method, "POST");
  assert.equal(seen.url, "/backend-api/codex/responses?client_version=0.172.0");
  assert.deepEqual(pairsOf(seen.rawHeaders), [
    "Host: chatgpt.com",
    "X-Dup: one",
    `aUtHoRiZaTiOn: Bearer ${codexSecrets.access}`,
    `chatgpt-account-id: ${codexSecrets.accountId}`,
    "x-dup: two",
    "Cookie: session=guest",
    "Originator: codex_cli_rs",
    "Content-Length: 11",
    "Connection: keep-alive",
  ]);
  assert.equal(seen.body.toString(), '{"a":"%2e"}');
  await within("the audit row", audit.first);
  const [row, ...others] = state.logs(instance.id);
  assert.deepEqual(others, []);
  assert.equal(row?.operation, "model.codex");
  assert.equal(row.repository, null);
  assert.equal(row.allowed, true);
  assert.equal(row.reason, "codex account alpha");
  assert.equal(row.outcome, "completed");
  assert.equal(row.upstreamStatus, 200);
  noCodexSecrets(state.logs(instance.id), stderr, reply);
  assert.deepEqual(stderr, []);
});

test.each([
  ["POST", "/backend-api/codex/responses", "{}"],
  ["GET", "/backend-api/codex/models?client_version=0.172.0", undefined],
  ["POST", "/backend-api/codex/alpha/search", "{}"],
  ["POST", "/backend-api/codex/images/generations", "{}"],
  ["POST", "/backend-api/codex/images/edits", "{}"],
  ["GET", "/backend-api/wham/usage", undefined],
  ["GET", "/backend-api/wham/usage?a=b%20c&d=e+f&g=~._-", undefined],
  ["GET", "/backend-api/wham/usage?", undefined],
] as const)(
  "%s %s is lent the login byte for byte",
  async (method, target, body) => {
    const { socket, provider } = await startCodex();
    const reply = await codex(
      socket,
      method,
      target,
      { authorization: codexPlaceholder },
      body,
    );
    assert.equal(reply.status, 200);
    const seen = lastRequest(provider);
    assert.equal(seen.url, target);
    assert.equal(seen.headers.authorization, `Bearer ${codexSecrets.access}`);
    assert.equal(seen.headers["chatgpt-account-id"], codexSecrets.accountId);
    assert.equal(seen.body.toString(), body ?? "");
  },
);

test("a placeholder request for any other method or path is answered 404 by the gateway, not sent, and audited", async () => {
  const { socket, instance, state, provider } = await startCodex();
  const stderr = captureStderr();
  const cases: [string, string][] = [
    ["GET", "/backend-api/codex/responses"],
    ["POST", "/backend-api/codex/models"],
    ["POST", "/backend-api/codex/responses/"],
    ["POST", "/backend-api/codex/responses/x"],
    ["POST", "//backend-api/codex/responses"],
    ["POST", "/backend-api/codex/./responses"],
    ["POST", "/backend-api/codex/x/../responses"],
    ["POST", "/backend-api/codex/%72esponses"],
    ["POST", "/backend-api/codex%2fresponses"],
    ["POST", "/Backend-Api/codex/responses"],
    ["POST", "/backend-api/codex/RESPONSES"],
    ["POST", "/backend-api/codex/responses;x"],
    ["POST", "/backend-api/codex/responses#x"],
    ["POST", "/backend-api/codex/responses?a=<"],
    ["POST", "/backend-api/codex/responses?a=b/c"],
    ["POST", "/backend-api/codex/responses?a=b?c"],
    ["GET", "/backend-api/wham/accounts/check"],
    ["GET", "/backend-api/wham/usage/"],
    ["POST", "/oauth/token"],
    ["GET", "/"],
  ];
  for (const [method, target] of cases) {
    const reply = await codex(
      socket,
      method,
      target,
      { authorization: codexPlaceholder },
      method === "POST" ? "{}" : undefined,
    );
    assert.equal(reply.status, 404, `${method} ${target}`);
    assert.deepEqual(codexBody(reply), {
      message: codexNotLentMessage,
      type: "cog_gateway",
    });
  }
  assert.equal(provider.requests.length, 0);
  const rows = state.logs(instance.id);
  assert.equal(rows.length, cases.length);
  for (const row of rows) {
    assert.equal(row.operation, "model.codex");
    assert.equal(row.allowed, false);
    assert.equal(row.outcome, "denied");
  }
  noCodexSecrets(rows, stderr);
  assert.deepEqual(stderr, []);
});

test("a lower-case method is not lent the login", async () => {
  const { socket, provider } = await startCodex();
  const reply = await exchange(
    socket,
    codexName,
    rawRequest(
      "post",
      "/backend-api/codex/responses",
      codexName,
      `authorization: ${codexPlaceholder}\r\ncontent-length: 0`,
    ),
  );
  assert.ok(statusOf(reply) === 404 || statusOf(reply) === 400, reply);
  assert.equal(provider.requests.length, 0);
});

test("a request with no credential goes to the provider as sent, whatever its path, with or without a login", async () => {
  for (const record of [{}, null]) {
    const { socket, instance, state, provider } = await startCodex({ record });
    const audit = recordFinishes(state);
    const reply = await codex(socket, "GET", "/backend-api/anything/../x?a=<", {
      Cookie: "session=guest",
    });
    assert.equal(reply.status, 200);
    const seen = lastRequest(provider);
    assert.equal(seen.url, "/backend-api/anything/../x?a=<");
    assert.deepEqual(headerValues(seen.rawHeaders, "authorization"), []);
    assert.deepEqual(headerValues(seen.rawHeaders, "chatgpt-account-id"), []);
    await within("the audit row", audit.first);
    const [row, ...others] = state.logs(instance.id);
    assert.deepEqual(others, []);
    assert.equal(row?.operation, "model.codex");
    assert.equal(row.allowed, true);
    assert.equal(row.reason, "no credential");
  }
});

test.each([
  "chatgpt-account-id",
  "ChatGPT-Account-ID",
  "x-openai-account-routing-override",
  "OpenAI-Organization",
  "openai-project",
  "X-OpenAI-FedRAMP",
])(
  "a request that carries %s is refused 403 and not sent, with or without a credential",
  async (name) => {
    const { socket, instance, state, provider } = await startCodex();
    for (const headers of [
      { [name]: "x", authorization: codexPlaceholder },
      { [name]: "x" },
    ]) {
      const reply = await codex(
        socket,
        "POST",
        "/backend-api/codex/responses",
        headers,
        "{}",
      );
      assert.equal(reply.status, 403);
      codexBody(reply);
    }
    assert.equal(provider.requests.length, 0);
    assert.deepEqual(
      state.logs(instance.id).map((row) => row.allowed),
      [false, false],
    );
  },
);

test("the Codex host accepts only its own placeholder, and refuses x-api-key", async () => {
  const { socket, provider } = await startCodex();
  const cases: Record<string, string>[] = [
    { authorization: "Bearer cog" },
    { authorization: codexPlaceholderCredential },
    { authorization: `Bearer ${codexPlaceholderCredential}x` },
    { authorization: `bearer ${codexPlaceholderCredential}` },
    { authorization: "Bearer real-token" },
    { authorization: codexPlaceholder, "x-api-key": "k" },
  ];
  for (const headers of cases) {
    const reply = await codex(
      socket,
      "POST",
      "/backend-api/codex/responses",
      headers,
      "{}",
    );
    assert.equal(reply.status, 403, JSON.stringify(headers));
    codexBody(reply);
  }
  assert.equal(provider.requests.length, 0);
});

test("the Claude and Fireworks hosts do not accept the Codex placeholder, and the Codex host does not accept Bearer cog", async () => {
  const { socket, provider, anthropic } = await startCodex();
  assert.equal(
    (
      await claude(socket, "POST", "/v1/messages", {
        authorization: codexPlaceholder,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fireworks(socket, "POST", "/v1/messages", {
        authorization: codexPlaceholder,
      })
    ).status,
    403,
  );
  assert.equal(provider.requests.length, 0);
  assert.equal(anthropic.requests.length, 0);
});

test("the Codex health path is answered by the gateway", async () => {
  const { socket, provider, state, instance } = await startCodex();
  const reply = await codex(socket, "GET", "/__cog__/health");
  assert.equal(reply.status, 200);
  assert.equal(provider.requests.length, 0);
  assert.equal(state.logs(instance.id)[0]?.operation, "public.read");
});

async function upgradeAttempt(
  socket: string,
  host: string,
  method: string,
  target: string,
  headers: Record<string, string>,
): Promise<string> {
  const client = tlsConnect({
    path: socket,
    servername: host,
    rejectUnauthorized: false,
  });
  defer(() => {
    client.destroy();
  });
  let received = "";
  const head = signal();
  client.on("data", (chunk: Buffer) => {
    received += chunk.toString();
    if (received.includes("\r\n\r\n")) {
      head.resolve();
    }
  });
  client.write(
    `${method} ${target} HTTP/1.1\r\nhost: ${host}\r\n` +
      Object.entries(headers)
        .map(([name, value]) => `${name}: ${value}\r\n`)
        .join("") +
      "connection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\n" +
      `sec-websocket-key: ${btoa("the sample nonce")}\r\ncontent-length: 0\r\n\r\n`,
  );
  await within("the answer's head", head.promise);
  return received;
}

test.each([
  ["GET", "/backend-api/codex/responses", { authorization: codexPlaceholder }],
  ["GET", "/anything", {}],
  ["POST", "/backend-api/codex/responses", { authorization: "Bearer cog" }],
  ["GET", "/backend-api/codex/responses", { "chatgpt-account-id": "x" }],
] as const)(
  "an Upgrade request to the Codex host (%s %s) is answered 426 with no body, no audit row and no stderr line",
  async (method, target, headers) => {
    const { socket, provider, state, instance } = await startCodex();
    const stderr = captureStderr();
    const reply = await upgradeAttempt(
      socket,
      codexName,
      method,
      target,
      headers,
    );
    assert.match(reply, /^HTTP\/1\.1 426 /);
    assert.match(reply, /\r\ncontent-length: 0\r\n/i);
    assert.ok(reply.endsWith("\r\n\r\n"), JSON.stringify(reply));
    assert.equal(provider.requests.length, 0);
    assert.deepEqual(state.logs(instance.id), []);
    assert.deepEqual(stderr, []);
  },
);

test("an Upgrade request to the Claude and Fireworks hosts is handled as an ordinary request, with the upgrade headers withheld", async () => {
  const { socket, provider, anthropic, state, instance } = await startFireworks(
    keys.one,
  );
  for (const [host, stub, expected] of [
    [claudeName, anthropic, `Bearer ${tokens.alpha}`],
    [fireworksName, provider, `Bearer ${keys.one}`],
  ] as const) {
    const reply = await upgradeAttempt(
      socket,
      host,
      "POST",
      "/v1/messages",
      poolHeaders,
    );
    assert.match(reply, /^HTTP\/1\.1 200 /);
    const seen = lastRequest(stub);
    assert.equal(seen.headers.authorization, expected);
    assert.equal(seen.headers.upgrade, undefined);
    assert.deepEqual(headerValues(seen.rawHeaders, "connection"), [
      "keep-alive",
    ]);
    assert.deepEqual(headerValues(seen.rawHeaders, "upgrade"), []);
  }
  assert.deepEqual(
    state
      .logs(instance.id)
      .map((row) => row.operation)
      .toSorted(compareCodeUnits),
    ["model.claude", "model.fireworks"],
  );
});

test("an upstream 401 to a lent request is answered 503 with Retry-After, audited as 401, starts a refresh, and the retry carries the new login", async () => {
  const { socket, instance, state, provider, endpoint, codexDirectory } =
    await startCodex({
      respond: (request, response) => {
        request.resume();
        request.once("end", () => {
          if (
            request.headers.authorization === `Bearer ${codexSecrets.access}`
          ) {
            response
              .writeHead(401, { "content-type": "application/json" })
              .end(
                `{"error":"${codexSecrets.access} ${codexSecrets.refresh}"}`,
              );
          } else {
            response.writeHead(200).end("ok");
          }
        });
      },
    });
  const stderr = captureStderr();
  const audit = recordFinishes(state, 2);
  const first = await codex(
    socket,
    "POST",
    "/backend-api/codex/responses",
    { authorization: codexPlaceholder, originator: "codex_cli_rs" },
    "{}",
  );
  assert.equal(first.status, 503);
  assert.equal(first.headers["retry-after"], "1");
  assert.equal(first.headers["content-type"], "application/json");
  const error = codexBody(first);
  assert.equal(error.type, "cog_gateway");
  assert.ok(error.message.startsWith("cog gateway: "));
  noCodexSecrets(first.body.toString(), first.rawHeaders);
  const second = await codex(
    socket,
    "POST",
    "/backend-api/codex/responses",
    { authorization: codexPlaceholder },
    "{}",
  );
  assert.equal(second.status, 200);
  assert.equal(second.body.toString(), "ok");
  assert.equal(
    lastRequest(provider).headers.authorization,
    `Bearer ${codexSecrets.renewed}`,
  );
  assert.equal(
    lastRequest(provider).headers["chatgpt-account-id"],
    codexSecrets.accountId,
  );
  assert.equal(endpoint.requests.length, 1);
  const [refresh] = endpoint.requests;
  assert.equal(refresh?.body.grant_type, "refresh_token");
  assert.equal(refresh.body.refresh_token, codexSecrets.refresh);
  assert.equal(refresh.body.refresh_reason, "unauthorized_recovery");
  assert.equal(refresh.headers.originator, "codex_cli_rs");
  await within("the audit rows", audit.all);
  assert.deepEqual(
    audit.calls.map(({ status, outcome }) => ({ status, outcome })),
    [
      { status: 401, outcome: "completed" },
      { status: 200, outcome: "completed" },
    ],
  );
  const saved = JSON.parse(
    readFileSync(path.join(codexDirectory, "alpha.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(saved.access_token, codexSecrets.renewed);
  noCodexSecrets(state.logs(instance.id), stderr);
});

function expiringLogin(): string {
  const claims = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 60 }),
  ).toString("base64url");
  return `e30.${claims}.cdx-made-up-expiring`;
}

test("a VM that is disabled while its request waits for a refresh is refused, and the login is not sent", async () => {
  const hold = signal();
  const expiring = expiringLogin();
  const { socket, instance, state, provider, endpoint } = await startCodex({
    record: { access_token: expiring },
    hold: hold.promise,
  });
  const pending = codex(
    socket,
    "POST",
    "/backend-api/codex/responses",
    { authorization: codexPlaceholder },
    "{}",
  );
  await within("the refresh request", endpoint.arrived);
  state.disable("lima:work", "tester");
  hold.resolve();
  const reply = await pending;
  assert.equal(reply.status, 403);
  assert.equal(
    codexBody(reply).message,
    "cog gateway: VM access has been revoked",
  );
  assert.equal(provider.requests.length, 0);
  const [row, ...others] = state.logs(instance.id);
  assert.deepEqual(others, []);
  assert.equal(row?.allowed, false);
  assert.equal(row.reason, "VM access has been revoked");
  noCodexSecrets(reply.body.toString(), state.logs(instance.id));
});

test("stop() waits for a refresh that no request is waiting for, so that its tokens are saved", async () => {
  const hold = signal();
  const { socket, gateway, endpoint, codexDirectory } = await startCodex({
    respond: (request, response) => {
      request.resume();
      request.once("end", () => {
        response
          .writeHead(401, { "content-type": "application/json" })
          .end("{}");
      });
    },
    hold: hold.promise,
  });
  const reply = await codex(
    socket,
    "POST",
    "/backend-api/codex/responses",
    { authorization: codexPlaceholder },
    "{}",
  );
  assert.equal(reply.status, 503);
  await within("the refresh request", endpoint.arrived);
  let stopped = false;
  const stopping = (async () => {
    await gateway.stop();
    stopped = true;
  })();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stopped, false);
  hold.resolve();
  await within("stop()", stopping);
  const record = JSON.parse(
    readFileSync(path.join(codexDirectory, "alpha.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(record.access_token, codexSecrets.renewed);
  assert.equal(record.refresh_token, codexSecrets.renewedRefresh);
});

test("no account, an unusable store and an unusable account answer a placeholder request 503 with a fixed message and the shape with no code, while a request with no credential goes through", async () => {
  const cases: [string, Parameters<typeof startCodex>[0], string][] = [
    [
      "no directory",
      { record: null },
      "no Codex account is configured on the Mac",
    ],
    [
      "a bad record",
      {
        directory: (directory) => {
          codexRecord(directory, "alpha", {}, 0o644);
        },
      },
      "the Codex accounts are not usable on the Mac",
    ],
    [
      "an unusable account",
      { record: { unusable: "the refresh token has expired" } },
      "the Codex account is not usable on the Mac",
    ],
  ];
  for (const [what, options, message] of cases) {
    const { socket, instance, state, provider } = await startCodex(options);
    const stderr = captureStderr();
    const reply = await codex(
      socket,
      "POST",
      "/backend-api/codex/responses",
      { authorization: codexPlaceholder },
      "{}",
    );
    assert.equal(reply.status, 503, what);
    assert.deepEqual(codexBody(reply), {
      message: `cog gateway: ${message}`,
      type: "cog_gateway",
    });
    assert.equal(provider.requests.length, 0, what);
    const [row] = state.logs(instance.id);
    assert.equal(row?.operation, "model.codex");
    assert.equal(row.allowed, false);
    assert.equal(row.reason, message);
    const direct = await codex(socket, "GET", "/backend-api/anything");
    assert.equal(direct.status, 200, what);
    noCodexSecrets(reply, state.logs(instance.id), stderr);
    mock.restore();
  }
});

test("a gateway with no Codex directory configured answers a placeholder request 503", async () => {
  const provider = await startModelStub();
  const { socket } = await startGateway({
    models: { codex: provider.origin },
  });
  const reply = await codex(
    socket,
    "POST",
    "/backend-api/codex/responses",
    { authorization: codexPlaceholder },
    "{}",
  );
  assert.equal(reply.status, 503);
  assert.equal(provider.requests.length, 0);
});

test("a login added to the directory is lent after a sync and not before", async () => {
  const { socket, gateway, codexDirectory, provider } = await startCodex({
    record: null,
  });
  const lent = (): Promise<ModelReply> =>
    codex(
      socket,
      "POST",
      "/backend-api/codex/responses",
      { authorization: codexPlaceholder },
      "{}",
    );
  assert.equal((await lent()).status, 503);
  codexRecord(codexDirectory, "alpha");
  assert.equal((await lent()).status, 503);
  const admin = gateway.options.adminSocket;
  assert.equal(await requestSync(admin), 200);
  assert.equal((await lent()).status, 200);
  assert.equal(provider.requests.length, 1);
});

test("a Codex response's account headers and cookies pass through untouched", async () => {
  const { socket } = await startCodex({
    respond: (request, response) => {
      request.resume();
      response.writeHead(200, {
        "set-cookie": ["a=1", "b=2"],
        "x-codex-active-limit": "premium",
        "x-codex-primary-used-percent": "12",
      });
      response.end("ok");
    },
  });
  const reply = await codex(socket, "GET", "/backend-api/wham/usage", {
    authorization: codexPlaceholder,
  });
  assert.deepEqual(headerValues(reply.rawHeaders, "set-cookie"), [
    "a=1",
    "b=2",
  ]);
  assert.equal(reply.headers["x-codex-active-limit"], "premium");
});

function adminCodex(
  adminSocket: string,
  method: string,
  target: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { socketPath: adminSocket, path: target, method, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        response.once("end", () => {
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    request.once("error", reject);
    request.end();
  });
}

test("GET /codex on the admin socket says none when no store is configured", async () => {
  const { gateway } = await startGateway({ models: {} });
  const answer = await adminCodex(gateway.options.adminSocket, "GET", "/codex");
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body), {
    state: "none",
    reason: null,
    accounts: [],
  });
});

test("GET /codex answers the accounts and their readings, and never a token or an account ID", async () => {
  const { gateway, socket, endpoint } = await startCodex({
    respond: (request, response) => {
      request.resume();
      response.writeHead(200, {
        "x-codex-active-limit": "premium",
        "x-codex-primary-used-percent": "12",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 600),
      });
      response.end("ok");
    },
  });
  const admin = gateway.options.adminSocket;
  const before = await adminCodex(admin, "GET", "/codex");
  assert.equal(before.status, 200);
  assert.deepEqual(JSON.parse(before.body), {
    state: "usable",
    reason: null,
    accounts: [
      {
        name: "alpha",
        inUse: true,
        unusable: null,
        expires: null,
        refreshFailure: null,
        saveFailure: null,
        refusedSince: null,
        readings: [],
      },
    ],
  });
  assert.equal(
    (
      await codex(socket, "GET", "/backend-api/wham/usage", {
        authorization: codexPlaceholder,
      })
    ).status,
    200,
  );
  const after = JSON.parse((await adminCodex(admin, "GET", "/codex")).body) as {
    accounts: {
      readings: { limit: string; primary: { usedPercent: number } }[];
    }[];
  };
  const [reading] = after.accounts.flatMap((account) => account.readings);
  assert.equal(reading?.limit, "premium");
  assert.equal(reading.primary.usedPercent, 12);
  noCodexSecrets(before.body, JSON.stringify(after));
  assert.equal(endpoint.requests.length, 0);
});

test("GET /codex says unusable with the reason when a record is bad", async () => {
  const { gateway } = await startCodex({
    directory: (directory) => {
      codexRecord(directory, "alpha", {}, 0o644);
    },
  });
  const answer = JSON.parse(
    (await adminCodex(gateway.options.adminSocket, "GET", "/codex")).body,
  ) as { state: string; reason: string; accounts: unknown[] };
  assert.equal(answer.state, "unusable");
  assert.match(answer.reason, /alpha is accessible to group or other/);
  noCodexSecrets(answer);
});

test("POST /codex/remove revokes the refresh token, removes the record and drops the account", async () => {
  const { gateway, codexDirectory, revoke, socket, provider } =
    await startCodex();
  const admin = gateway.options.adminSocket;
  const answer = await adminCodex(admin, "POST", "/codex/remove/alpha");
  assert.equal(answer.status, 200);
  assert.deepEqual(JSON.parse(answer.body), {
    result: "removed",
    revoke: "revoked",
  });
  assert.equal(revoke.requests.length, 1);
  assert.equal(revoke.requests[0]?.body.token, codexSecrets.refresh);
  assert.equal(existsSync(path.join(codexDirectory, "alpha.json")), false);
  assert.equal(
    (
      JSON.parse((await adminCodex(admin, "GET", "/codex")).body) as {
        accounts: unknown[];
      }
    ).accounts.length,
    0,
  );
  const reply = await codex(socket, "GET", "/backend-api/wham/usage", {
    authorization: codexPlaceholder,
  });
  assert.equal(reply.status, 503);
  assert.equal(provider.requests.length, 0);
  noCodexSecrets(answer.body);
  assert.deepEqual(
    JSON.parse((await adminCodex(admin, "POST", "/codex/remove/alpha")).body),
    { result: "unknown" },
  );
});

test("POST /codex/remove removes the record when the revoke fails and says so", async () => {
  const { gateway, codexDirectory, revoke } = await startCodex({
    revokeStatus: 500,
  });
  const answer = await adminCodex(
    gateway.options.adminSocket,
    "POST",
    "/codex/remove/alpha",
  );
  assert.deepEqual(JSON.parse(answer.body), {
    result: "removed",
    revoke: "failed",
  });
  assert.equal(revoke.requests.length, 1);
  assert.equal(existsSync(path.join(codexDirectory, "alpha.json")), false);
});

test("POST /codex/remove of an unusable account attempts no revoke", async () => {
  const { gateway, revoke } = await startCodex({
    record: { unusable: "the refresh token has expired" },
  });
  const answer = await adminCodex(
    gateway.options.adminSocket,
    "POST",
    "/codex/remove/alpha",
  );
  assert.deepEqual(JSON.parse(answer.body), {
    result: "removed",
    revoke: "not attempted",
  });
  assert.equal(revoke.requests.length, 0);
});

test("POST /codex/remove answers failed with the store's message when the record cannot be unlinked", async () => {
  const { gateway, codexDirectory } = await startCodex();
  chmodSync(codexDirectory, 0o500);
  defer(() => {
    chmodSync(codexDirectory, 0o700);
  });
  const answer = await adminCodex(
    gateway.options.adminSocket,
    "POST",
    "/codex/remove/alpha",
  );
  assert.equal(answer.status, 200);
  const parsed = JSON.parse(answer.body) as { result: string; message: string };
  assert.equal(parsed.result, "failed");
  assert.match(parsed.message, /^cannot remove Codex account alpha \(/);
  noCodexSecrets(answer.body);
});

test("POST /codex/rename moves the account and its file and never replaces one", async () => {
  const { gateway, codexDirectory } = await startCodex({
    directory: (directory) => {
      codexRecord(directory, "alpha");
      codexRecord(directory, "charlie");
    },
  });
  const admin = gateway.options.adminSocket;
  const rename = async (from: string, to: string): Promise<unknown> =>
    JSON.parse(
      (await adminCodex(admin, "POST", `/codex/rename/${from}/${to}`)).body,
    );
  assert.deepEqual(await rename("alpha", "bravo"), { result: "renamed" });
  assert.deepEqual(readdirSync(codexDirectory).toSorted(compareCodeUnits), [
    "bravo.json",
    "charlie.json",
  ]);
  assert.deepEqual(await rename("bravo", "charlie"), { result: "exists" });
  assert.deepEqual(await rename("alpha", "delta"), { result: "unknown" });
  const names = (
    JSON.parse((await adminCodex(admin, "GET", "/codex")).body) as {
      accounts: { name: string }[];
    }
  ).accounts.map((account) => account.name);
  assert.deepEqual(names, ["bravo", "charlie"]);
});

test.each([
  ["GET", "/codex/remove/alpha"],
  ["POST", "/codex"],
  ["POST", "/codex/"],
  ["POST", "/codex/remove"],
  ["POST", "/codex/remove/"],
  ["POST", "/codex/remove/Alpha"],
  ["POST", "/codex/remove/alpha/bravo"],
  ["POST", "/codex/remove/alpha?x=1"],
  ["POST", "/codex/remove/..%2Falpha"],
  ["POST", "/codex/rename/alpha"],
  ["POST", "/codex/rename/alpha/"],
  ["POST", "/codex/rename/alpha/Bravo"],
  ["POST", "/codex/rename/alpha/bravo/charlie"],
  ["POST", `/codex/remove/${"a".repeat(33)}`],
  ["GET", "/codex/"],
  ["DELETE", "/codex"],
])(
  "the admin socket answers 404 to %s %s and changes nothing",
  async (method, target) => {
    const { gateway, codexDirectory } = await startCodex();
    const answer = await adminCodex(
      gateway.options.adminSocket,
      method,
      target,
    );
    assert.equal(answer.status, 404);
    assert.deepEqual(readdirSync(codexDirectory), ["alpha.json"]);
  },
);

test("the admin Codex requests need no store: remove and rename answer unknown", async () => {
  const { gateway } = await startGateway({ models: {} });
  const admin = gateway.options.adminSocket;
  assert.deepEqual(
    JSON.parse((await adminCodex(admin, "POST", "/codex/remove/alpha")).body),
    { result: "unknown" },
  );
  assert.deepEqual(
    JSON.parse(
      (await adminCodex(admin, "POST", "/codex/rename/alpha/bravo")).body,
    ),
    { result: "unknown" },
  );
});
