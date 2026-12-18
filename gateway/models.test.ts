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
import { test } from "bun:test";
import {
  classifyModel,
  codexError,
  codexPlaceholderCredential,
  codexPlaceholderLogin,
  codexRefusal,
  hasNoBody,
  isCodexLent,
  isReplayable,
  ModelDenied,
  modelRefusal,
  modelHostFor,
  modelHosts,
  modelRequestHeaders,
  modelResponseHeaders,
  ModelScanner,
  namesAdvisor,
  needsExplicitLength,
} from "./models.ts";
import { Secret } from "./secret.ts";

const host = ["Host", "api.anthropic.com"];
const placeholder = ["Authorization", "Bearer cog"];
const token = "sk-ant-oat01-made-up-token";

function classify(
  target: string,
  headers: string[] = [...host],
  method = "POST",
  poolHost = false,
): string {
  try {
    const result = classifyModel(method, target, headers, poolHost);
    return result.kind === "forward" ? result.route : result.kind;
  } catch (error) {
    assert.ok(error instanceof ModelDenied, String(error));
    return "refused";
  }
}

test("targets are judged only by their first character and their bytes, never decoded or normalised", () => {
  const cases: [string, string][] = [
    ["/v1/messages", "direct"],
    ["/v1/messages?beta=true", "direct"],
    ["/", "direct"],
    ["//x", "direct"],
    ["/a/../b/./c", "direct"],
    ["/a%2f..%2fb/%zz/%00", "direct"],
    ["/a\\b#frag", "direct"],
    ["/api/claude_cli/bootstrap", "direct"],
    ["/v1/x?a='b'&c={d}|[e]^f&g=%7B%22h%22%3A1%7D&i=%C3%BC&j=\"<>`", "direct"],
    [`/v1/x?${"q=%41&".repeat(3000)}`, "direct"],
    ["http://api.anthropic.com/v1/messages", "refused"],
    ["api.anthropic.com:443", "refused"],
    ["*", "refused"],
    ["", "refused"],
    ["v1/messages", "refused"],
    ["/v1/a b", "refused"],
    ["/v1/a\tb", "refused"],
    ["/v1/a\nb", "refused"],
    ["/v1/a\u{0}b", "refused"],
    ["/v1/a\u{7F}b", "refused"],
    ["/v1/\u{FC}", "refused"],
    ["/v1/\u{1F600}", "refused"],
  ];
  for (const [target, expected] of cases) {
    assert.equal(classify(target), expected, JSON.stringify(target));
  }
});

test("the exact pool target is answered locally for the pool host only", () => {
  assert.equal(classify("/__cog__/pool", [...host], "GET", true), "pool");
  assert.equal(
    classify("/__cog__/pool", [...host, "x-api-key", "k"], "GET", true),
    "pool",
  );
  assert.equal(classify("/__cog__/pool", [...host], "GET"), "direct");
  assert.deepEqual(classifyModel("GET", "/__cog__/pool", [...host]), {
    kind: "forward",
    route: "direct",
  });
  assert.equal(classify("/__cog__/pool?x=1", [...host], "GET", true), "direct");
  assert.equal(classify("/__cog__/pool/", [...host], "GET", true), "direct");
  assert.equal(classify("/__cog__/pool", [...host], "POST", true), "direct");
  assert.equal(classify("/__cog__/pool", [...host], "HEAD", true), "direct");
  assert.equal(classify("/__cog__/pool", [], "GET", true), "refused");
  assert.equal(
    classify(
      "/__cog__/pool",
      [...host, "transfer-encoding", "chunked"],
      "GET",
      true,
    ),
    "refused",
  );
});

test("the exact health target is answered locally, and nothing else is", () => {
  assert.equal(classify("/__cog__/health", [...host], "GET"), "health");
  assert.equal(
    classify("/__cog__/health", [...host, "x-api-key", "k"], "GET"),
    "health",
  );
  assert.equal(classify("/__cog__/health?x=1", [...host], "GET"), "direct");
  assert.equal(classify("/__cog__/health/", [...host], "GET"), "direct");
  assert.equal(classify("/__cog__/Health", [...host], "GET"), "direct");
  assert.equal(classify("/__cog__/health", [...host], "POST"), "direct");
  assert.equal(classify("/__cog__/health", [], "GET"), "refused");
});

test("credentials are classified on the raw header lines", () => {
  const cases: [string, string[], string][] = [
    ["no credential", [], "direct"],
    ["the placeholder", placeholder, "placeholder"],
    ["lower-case name", ["authorization", "Bearer cog"], "placeholder"],
    ["upper-case name", ["AUTHORIZATION", "Bearer cog"], "placeholder"],
    ["mixed-case name", ["AuThOrIzAtIoN", "Bearer cog"], "placeholder"],
    ["lower-case scheme", ["Authorization", "bearer cog"], "refused"],
    ["upper-case scheme", ["Authorization", "BEARER cog"], "refused"],
    ["trailing space", ["Authorization", "Bearer cog "], "refused"],
    ["leading space", ["Authorization", " Bearer cog"], "refused"],
    ["two spaces", ["Authorization", "Bearer  cog"], "refused"],
    ["upper-case value", ["Authorization", "Bearer COG"], "refused"],
    ["no scheme", ["Authorization", "cog"], "refused"],
    ["empty value", ["Authorization", ""], "refused"],
    ["a real-looking token", ["Authorization", `Bearer ${token}`], "refused"],
    ["basic", ["Authorization", "Basic Y29nOg=="], "refused"],
    [
      "the placeholder twice",
      [...placeholder, "authorization", "Bearer cog"],
      "refused",
    ],
    [
      "placeholder then token",
      [...placeholder, "authorization", `Bearer ${token}`],
      "refused",
    ],
    [
      "token then placeholder",
      ["authorization", `Bearer ${token}`, ...placeholder],
      "refused",
    ],
    ["x-api-key alone", ["x-api-key", "sk-ant-api03-x"], "refused"],
    ["x-api-key in other case", ["X-API-Key", "k"], "refused"],
    ["x-api-key empty", ["x-api-key", ""], "refused"],
    [
      "x-api-key with the placeholder",
      [...placeholder, "x-api-key", "k"],
      "refused",
    ],
    [
      "x-api-key before the placeholder",
      ["x-api-key", "k", ...placeholder],
      "refused",
    ],
    [
      "proxy-authorization is not a credential",
      ["Proxy-Authorization", "Basic x"],
      "direct",
    ],
    ["cookie is not a credential", ["Cookie", "a=b"], "direct"],
  ];
  for (const [name, headers, expected] of cases) {
    assert.equal(
      classify("/v1/messages", [...host, ...headers]),
      expected,
      name,
    );
  }
});

test("exactly one Host header is required, whatever its spelling", () => {
  assert.equal(classify("/x", []), "refused");
  assert.equal(classify("/x", ["host", "api.anthropic.com"]), "direct");
  assert.equal(classify("/x", ["HOST", "api.anthropic.com"]), "direct");
  assert.equal(
    classify("/x", [...host, "host", "api.anthropic.com"]),
    "refused",
  );
  assert.equal(classify("/x", [...host, "Host", "other"]), "refused");
  assert.equal(
    classify("/x", [...host, ...placeholder, "HOST", "x"]),
    "refused",
  );
});

test("a request that the two sides could frame differently is refused", () => {
  const cases: [string, string[], string][] = [
    ["no framing header", [], "direct"],
    ["one Content-Length", ["Content-Length", "2"], "direct"],
    ["one Transfer-Encoding", ["Transfer-Encoding", "chunked"], "direct"],
    [
      "two Content-Length lines, equal",
      ["Content-Length", "2", "content-length", "2"],
      "refused",
    ],
    [
      "two Content-Length lines, different",
      ["Content-Length", "2", "content-length", "3"],
      "refused",
    ],
    [
      "both",
      ["Content-Length", "2", "Transfer-Encoding", "chunked"],
      "refused",
    ],
    [
      "both, other case",
      ["content-length", "2", "TRANSFER-ENCODING", "chunked"],
      "refused",
    ],
    [
      "both, other order",
      ["Transfer-Encoding", "chunked", "Content-Length", "2"],
      "refused",
    ],
    [
      "a pooled request with both",
      [...placeholder, "Content-Length", "2", "Transfer-Encoding", "chunked"],
      "refused",
    ],
    ["chunked in another case", ["Transfer-Encoding", "Chunked"], "direct"],
    [
      "two Transfer-Encoding lines",
      ["Transfer-Encoding", "chunked", "transfer-encoding", "chunked"],
      "refused",
    ],
    [
      "a coding besides chunked",
      ["Transfer-Encoding", "gzip, chunked"],
      "refused",
    ],
    [
      "a coding that is not chunked",
      ["Transfer-Encoding", "identity"],
      "refused",
    ],
    [
      "a pooled request with a coding besides chunked",
      [...placeholder, "Transfer-Encoding", "gzip, chunked"],
      "refused",
    ],
  ];
  for (const [name, headers, expected] of cases) {
    assert.equal(classify("/x", [...host, ...headers]), expected, name);
  }
});

test("TRACE and a chunked body on a method that the client sends unframed are refused", () => {
  const chunked = ["Transfer-Encoding", "chunked"];
  const cases: [string, string[], string][] = [
    ["DELETE", chunked, "refused"],
    ["delete", chunked, "refused"],
    ["OPTIONS", chunked, "refused"],
    ["CONNECT", chunked, "refused"],
    ["GET", chunked, "refused"],
    ["HEAD", chunked, "refused"],
    ["DELETE", [...placeholder, ...chunked], "refused"],
    ["DELETE", ["Content-Length", "2"], "direct"],
    ["DELETE", [], "direct"],
    ["OPTIONS", [...placeholder, "Content-Length", "2"], "placeholder"],
    ["POST", chunked, "direct"],
    ["PUT", [...placeholder, ...chunked], "placeholder"],
    ["PATCH", chunked, "direct"],
    ["TRACE", [], "refused"],
    ["trace", ["Content-Length", "2"], "refused"],
    ["TRACE", [...placeholder, ...chunked], "refused"],
  ];
  for (const [method, headers, expected] of cases) {
    assert.equal(
      classify("/x", [...host, ...headers], method),
      expected,
      `${method} ${headers.join(" ")}`,
    );
  }
});

test("a Connection header may name only hop-by-hop headers, so it cannot have a checked header withheld", () => {
  const cases: [string, string][] = [
    ["close", "placeholder"],
    ["keep-alive", "placeholder"],
    ["Keep-Alive, TE", "placeholder"],
    ["Upgrade", "placeholder"],
    ["close,, ", "placeholder"],
    ["authorization", "refused"],
    ["close, Authorization", "refused"],
    ["host", "refused"],
    ["content-length", "refused"],
    ["x-api-key", "refused"],
    ["x-hop", "refused"],
  ];
  for (const [value, expected] of cases) {
    assert.equal(
      classify("/x", [...host, ...placeholder, "Connection", value]),
      expected,
      value,
    );
  }
  assert.equal(
    classify("/x", [...host, "Connection", "close", "connection", "x-hop"]),
    "refused",
  );
});

test("a refusal says which rule applied and carries the model operation's shape", () => {
  const reasons = new Set<string>();
  for (const [target, headers] of [
    ["http://x/", [...host]],
    ["/x", []],
    ["/x", [...host, "x-api-key", "k"]],
    ["/x", [...host, "Authorization", "Bearer other"]],
    ["/x", [...host, "Content-Length", "1", "Content-Length", "1"]],
    ["/x", [...host, "Connection", "authorization"]],
  ] as [string, string[]][]) {
    try {
      classifyModel("POST", target, headers);
      assert.fail("not refused");
    } catch (error) {
      assert.ok(error instanceof ModelDenied);
      reasons.add(error.message);
    }
  }
  assert.equal(reasons.size, 6);
});

test("the request header builder keeps order, spelling and duplicates, and changes only the credential", () => {
  const incoming = [
    "Host",
    "api.anthropic.com",
    "X-Dup",
    "one",
    "AUTHORIZATION",
    "Bearer cog",
    "x-dup",
    "two",
    "User-Agent",
    "claude-cli/2.1 (external, cli)",
    "Content-Length",
    "12",
    "Anthropic-Beta",
    "a",
    "anthropic-beta",
    "b",
    "X-Same",
    "1",
    "X-Same",
    "2",
  ];
  assert.deepEqual(modelRequestHeaders(incoming, new Secret(token)), [
    "Host",
    "api.anthropic.com",
    "X-Dup",
    "one",
    "AUTHORIZATION",
    `Bearer ${token}`,
    "x-dup",
    "two",
    "User-Agent",
    "claude-cli/2.1 (external, cli)",
    "Content-Length",
    "12",
    "Anthropic-Beta",
    "a",
    "anthropic-beta",
    "b",
    "X-Same",
    "1",
    "X-Same",
    "2",
  ]);
  const substituted = modelRequestHeaders(incoming, new Secret(token));
  assert.equal(substituted.filter((value) => value.includes(token)).length, 1);
  assert.equal(substituted.length, incoming.length);
});

test("the direct route forwards the client's list as it is, apart from the removals", () => {
  const incoming = [
    "Host",
    "api.anthropic.com",
    "Cookie",
    "a=b",
    "X-Forwarded-For",
    "198.51.100.7",
    "Via",
    "1.1 guest",
    "Proxy-Authorization",
    "x",
    "Forwarded",
    "for=x",
    "x-instance",
    "another",
    "Content-Type",
    "application/json",
  ];
  assert.deepEqual(modelRequestHeaders(incoming, null), [
    "Host",
    "api.anthropic.com",
    "Cookie",
    "a=b",
    "X-Forwarded-For",
    "198.51.100.7",
    "Via",
    "1.1 guest",
    "Forwarded",
    "for=x",
    "x-instance",
    "another",
    "Content-Type",
    "application/json",
  ]);
  const bytes = ["Host", "h", "Authorization", "Bearer cog"];
  assert.deepEqual(modelRequestHeaders(bytes, null), bytes);
  assert.deepEqual(modelRequestHeaders([], null), []);
});

test("hop-by-hop headers and Expect are removed", () => {
  const incoming = [
    "Host",
    "h",
    "Connection",
    "Keep-Alive, TE",
    "connection",
    "upgrade",
    "Keep-Alive",
    "timeout=5",
    "Proxy-Authenticate",
    "x",
    "Proxy-Authorization",
    "x",
    "Proxy-Connection",
    "keep-alive",
    "TE",
    "trailers",
    "Trailer",
    "x",
    "Transfer-Encoding",
    "chunked",
    "Upgrade",
    "websocket",
    "Expect",
    "100-continue",
    "X-Kept",
    "1",
  ];
  assert.deepEqual(modelRequestHeaders(incoming, null), [
    "Host",
    "h",
    "X-Kept",
    "1",
  ]);
  assert.deepEqual(modelRequestHeaders(incoming, new Secret(token)), [
    "Host",
    "h",
    "X-Kept",
    "1",
  ]);
});

test("the builders reject a list that does not pair names with values", () => {
  const message = "header list must alternate names and values";
  assert.throws(() => modelRequestHeaders(["Host"], null), { message });
  assert.throws(() => modelResponseHeaders(["a"]), { message });
});

test("a body-less request is told from one that has a body", () => {
  assert.equal(hasNoBody([...host]), true);
  assert.equal(hasNoBody([...host, "Content-Length", "0"]), true);
  assert.equal(hasNoBody([...host, "Content-Length", "1"]), false);
  assert.equal(hasNoBody([...host, "Transfer-Encoding", "chunked"]), false);
  assert.equal(needsExplicitLength("POST", [...host]), true);
  assert.equal(needsExplicitLength("post", [...host]), true);
  assert.equal(needsExplicitLength("PUT", [...host]), true);
  assert.equal(needsExplicitLength("PROPFIND", [...host]), true);
  assert.equal(
    needsExplicitLength("POST", [...host, "Content-Length", "0"]),
    false,
  );
  assert.equal(
    needsExplicitLength("POST", [...host, "Transfer-Encoding", "chunked"]),
    false,
  );
  for (const method of [
    "GET",
    "HEAD",
    "DELETE",
    "OPTIONS",
    "TRACE",
    "CONNECT",
    "get",
  ]) {
    assert.equal(needsExplicitLength(method, [...host]), false, method);
  }
});

test("only a safe request with no body is sent again after a reset", () => {
  for (const [method, headers, expected] of [
    ["GET", [...host], true],
    ["get", [...host], true],
    ["HEAD", [...host], true],
    ["OPTIONS", [...host, "Content-Length", "0"], true],
    ["GET", [...host, "Content-Length", "2"], false],
    ["GET", [...host, "Transfer-Encoding", "chunked"], false],
    ["POST", [...host], false],
    ["POST", [...host, "Content-Length", "0"], false],
    ["PATCH", [...host], false],
    ["PUT", [...host], false],
    ["DELETE", [...host], false],
  ] as const) {
    assert.equal(
      isReplayable(method, headers),
      expected,
      `${method} ${headers.join(" ")}`,
    );
  }
});

test("response headers keep order, spelling and duplicates, and lose only hop-by-hop headers and those Connection names", () => {
  const upstream = [
    "Content-Type",
    "text/event-stream",
    "Set-Cookie",
    "a=1",
    "set-cookie",
    "b=2",
    "Connection",
    "X-Hop",
    "Keep-Alive",
    "timeout=5",
    "Transfer-Encoding",
    "chunked",
    "X-Hop",
    "1",
    "Proxy-Authenticate",
    "x",
    "Trailer",
    "x",
    "TE",
    "x",
    "Upgrade",
    "x",
    "Proxy-Authorization",
    "x",
    "Proxy-Connection",
    "keep-alive",
    "Content-Encoding",
    "gzip",
    "request-id",
    "req_1",
    "x-other-request-id",
    "kept",
    "x-should-retry",
    "false",
    "Content-Length",
    "5",
  ];
  assert.deepEqual(modelResponseHeaders(upstream), [
    "Content-Type",
    "text/event-stream",
    "Set-Cookie",
    "a=1",
    "set-cookie",
    "b=2",
    "Content-Encoding",
    "gzip",
    "request-id",
    "req_1",
    "x-other-request-id",
    "kept",
    "x-should-retry",
    "false",
    "Content-Length",
    "5",
  ]);
});

test("a refusal is the provider's error shape with the right type for its status, and only a final one tells the client not to retry", () => {
  assert.deepEqual(modelRefusal(503, "no way", "req-1", false).headers, {
    "content-type": "application/json",
  });
  for (const [status, type] of [
    [403, "permission_error"],
    [503, "api_error"],
  ] as const) {
    const refusal = modelRefusal(status, "no way", "req-1", true);
    assert.deepEqual(refusal.headers, {
      "content-type": "application/json",
      "x-should-retry": "false",
    });
    assert.deepEqual(JSON.parse(refusal.body), {
      type: "error",
      error: { type, message: "cog gateway: no way" },
      request_id: "req-1",
    });
  }
});

test("the model hosts are an explicit table that is matched on the exact Host value", () => {
  assert.deepEqual(
    modelHosts.map(({ host, upstream, operation, credential }) => [
      host,
      upstream,
      operation,
      credential,
    ]),
    [
      [
        "api.anthropic.com",
        "https://api.anthropic.com",
        "model.claude",
        "pool",
      ],
      [
        "api.fireworks.ai",
        "https://api.fireworks.ai",
        "model.fireworks",
        "key file",
      ],
      ["chatgpt.com", "https://chatgpt.com", "model.codex", "login"],
    ],
  );
  assert.equal(modelHostFor("chatgpt.com")?.operation, "model.codex");
  assert.equal(modelHostFor("api.fireworks.ai")?.operation, "model.fireworks");
  assert.equal(modelHostFor("api.anthropic.com")?.operation, "model.claude");
  for (const other of [
    undefined,
    "",
    "github.com",
    "api.fireworks.ai:443",
    "API.FIREWORKS.AI",
    "api.fireworks.ai.",
    "fireworks.ai",
    "x.api.fireworks.ai",
    "chatgpt.com:443",
    "CHATGPT.COM",
    "www.chatgpt.com",
    "chatgpt.com.",
  ]) {
    assert.equal(modelHostFor(other), undefined, String(other));
  }
});

test("the Fireworks host is held to the same request rules", () => {
  const fireworksHost = ["Host", "api.fireworks.ai"];
  const cases: [string, string[], string, string][] = [
    ["/inference/v1/messages?beta=true", [], "POST", "direct"],
    ["/inference/api/hello", [], "HEAD", "direct"],
    ["/inference/v1/messages", placeholder, "POST", "placeholder"],
    [
      "/inference/v1/messages",
      ["Authorization", "Bearer x"],
      "POST",
      "refused",
    ],
    ["/inference/v1/messages", ["x-api-key", "k"], "POST", "refused"],
    [
      "/inference/v1/messages",
      [...placeholder, "x-api-key", "k"],
      "POST",
      "refused",
    ],
    [
      "/inference/v1/messages",
      [...placeholder, "Connection", "authorization"],
      "POST",
      "refused",
    ],
    ["/inference/v1/messages", placeholder, "TRACE", "refused"],
    [
      "/inference/v1/messages",
      [...placeholder, "Transfer-Encoding", "chunked"],
      "GET",
      "refused",
    ],
    ["inference/v1/messages", [], "POST", "refused"],
    ["/__cog__/health", [], "GET", "health"],
  ];
  for (const [target, headers, method, expected] of cases) {
    assert.equal(
      classify(target, [...fireworksHost, ...headers], method),
      expected,
      `${method} ${target} ${headers.join(" ")}`,
    );
  }
  assert.equal(
    classify("/x", [...fireworksHost, "Host", "api.fireworks.ai"]),
    "refused",
  );
});

test("a key replaces the placeholder in place, and everything else in the list stays", () => {
  const key = "fw-made-up-one";
  const incoming = [
    "Host",
    "api.fireworks.ai",
    "X-A",
    "1",
    "aUtHoRiZaTiOn",
    "Bearer cog",
    "x-a",
    "2",
  ];
  assert.deepEqual(modelRequestHeaders(incoming, new Secret(key)), [
    "Host",
    "api.fireworks.ai",
    "X-A",
    "1",
    "aUtHoRiZaTiOn",
    `Bearer ${key}`,
    "x-a",
    "2",
  ]);
});

const codexHost = ["Host", "chatgpt.com"];
const codexBearer = ["Authorization", `Bearer ${codexPlaceholderCredential}`];

function classifyCodex(
  method: string,
  target: string,
  headers: string[] = [...codexHost],
): string {
  try {
    const result = classifyModel(method, target, headers, false, "login");
    return result.kind === "forward" ? result.route : result.kind;
  } catch (error) {
    assert.ok(error instanceof ModelDenied, String(error));
    return "refused";
  }
}

test("the Codex placeholder is an unsigned token whose only claim is an expiry in 2100", () => {
  const [header, payload, signature, ...rest] =
    codexPlaceholderCredential.split(".");
  assert.deepEqual(rest, []);
  assert.equal(signature, "cog");
  const decode = (part: string | undefined = ""): unknown =>
    JSON.parse(Buffer.from(part, "base64url").toString());
  assert.deepEqual(decode(header), { alg: "none", typ: "JWT" });
  assert.deepEqual(decode(payload), { exp: 4_102_444_800 });
  assert.equal(
    new Date(4_102_444_800 * 1000).toISOString(),
    "2100-01-01T00:00:00.000Z",
  );
});

test("the Codex placeholder login is one line of JSON that holds only placeholders", () => {
  const now = new Date("2026-11-30T12:34:56.789Z");
  const text = codexPlaceholderLogin(now);
  assert.equal(text.includes("\n"), false);
  const login = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(login), ["auth_mode", "tokens", "last_refresh"]);
  assert.equal(login.auth_mode, "chatgpt");
  assert.equal(login.last_refresh, "2026-11-30T12:34:56.789Z");
  const tokens = login.tokens as Record<string, string>;
  assert.deepEqual(Object.keys(tokens), [
    "id_token",
    "access_token",
    "refresh_token",
  ]);
  assert.equal(tokens.access_token, codexPlaceholderCredential);
  assert.equal(tokens.refresh_token, "cog");
  const [header, claims, signature, ...rest] = (tokens.id_token ?? "").split(
    ".",
  );
  assert.deepEqual(rest, []);
  assert.equal(signature, "cog");
  const decode = (part: string | undefined = ""): unknown =>
    JSON.parse(Buffer.from(part, "base64url").toString());
  assert.deepEqual(decode(header), { alg: "none", typ: "JWT" });
  assert.deepEqual(decode(claims), {});
  assert.notEqual(codexPlaceholderLogin(new Date(now.getTime() + 1000)), text);
});

test("the Codex login is lent only to the six method and path pairs, compared exactly", () => {
  const lent: [string, string][] = [
    ["POST", "/backend-api/codex/responses"],
    ["GET", "/backend-api/codex/models"],
    ["POST", "/backend-api/codex/alpha/search"],
    ["POST", "/backend-api/codex/images/generations"],
    ["POST", "/backend-api/codex/images/edits"],
    ["GET", "/backend-api/wham/usage"],
  ];
  for (const [method, target] of lent) {
    assert.equal(isCodexLent(method, target), true, `${method} ${target}`);
    assert.equal(
      classifyCodex(method, target, [...codexHost, ...codexBearer]),
      "placeholder",
    );
  }
  const notLent: [string, string][] = [
    ["GET", "/backend-api/codex/responses"],
    ["POST", "/backend-api/codex/models"],
    ["PUT", "/backend-api/codex/responses"],
    ["HEAD", "/backend-api/wham/usage"],
    ["post", "/backend-api/codex/responses"],
    ["Post", "/backend-api/codex/responses"],
    ["POST", "/backend-api/codex/responses/"],
    ["POST", "/backend-api/codex/responses//"],
    ["POST", "//backend-api/codex/responses"],
    ["POST", "/backend-api/codex/./responses"],
    ["POST", "/backend-api/codex/x/../responses"],
    ["POST", "/backend-api/codex/%2e%2e/codex/responses"],
    ["POST", "/backend-api/codex/%72esponses"],
    ["POST", "/backend-api/codex%2fresponses"],
    ["POST", "/Backend-Api/codex/responses"],
    ["POST", "/backend-api/codex/Responses"],
    ["POST", "/backend-api/codex/responses.json"],
    ["POST", "/backend-api/codex/responses;a=b"],
    ["POST", "/backend-api/codex/responses#a"],
    ["POST", "/backend-api/codex/responses\\"],
    ["POST", "/backend-api/codex"],
    ["POST", "/backend-api"],
    ["POST", "/"],
    ["GET", "/backend-api/wham/usage/"],
    ["GET", "/backend-api/wham/accounts/check"],
    ["GET", "/backend-api/wham/usages"],
    ["POST", "/oauth/token"],
    ["POST", "/__cog__/pool"],
  ];
  for (const [method, target] of notLent) {
    assert.equal(isCodexLent(method, target), false, `${method} ${target}`);
    assert.equal(
      classifyCodex(method, target, [...codexHost, ...codexBearer]),
      "notLent",
      `${method} ${target}`,
    );
    assert.equal(classifyCodex(method, target), "direct");
  }
});

test("the query of a lent request holds plain characters only", () => {
  const good = [
    "",
    "a",
    "a=b",
    "a=b&c=d",
    "client_version=0.172.0",
    "a=%20b%2F",
    "a=b+c",
    "a=~._-",
    `a=${"x".repeat(5000)}`,
  ];
  for (const query of good) {
    assert.equal(
      isCodexLent("GET", `/backend-api/wham/usage?${query}`),
      true,
      query,
    );
  }
  const bad = [
    "a=b c",
    "a=<",
    "a=>",
    "a=b/c",
    "a=b?c",
    "a=b#c",
    "a='b'",
    'a="b"',
    "a=b;c",
    "a=b\\c",
    "a={b}",
    "a=[b]",
    "a=b|c",
    "a=b^c",
    "a=b`c",
    "a=\u{FC}",
    "a=:",
    "a=@",
    "a=!",
    "a=$",
    "a=*",
    "a=(",
    "a=,",
  ];
  for (const query of bad) {
    assert.equal(
      isCodexLent("GET", `/backend-api/wham/usage?${query}`),
      false,
      query,
    );
  }
});

test("the Codex host refuses a header that chooses the account, workspace or region, with or without a credential", () => {
  for (const name of [
    "chatgpt-account-id",
    "ChatGPT-Account-Id",
    "CHATGPT-ACCOUNT-ID",
    "x-openai-account-routing-override",
    "X-OpenAI-Account-Routing-Override",
    "openai-organization",
    "OpenAI-Organization",
    "openai-project",
    "OpenAI-Project",
    "x-openai-fedramp",
    "X-OpenAI-FedRAMP",
  ]) {
    for (const credential of [[], codexBearer]) {
      for (const target of ["/backend-api/codex/responses", "/other"]) {
        assert.equal(
          classifyCodex("POST", target, [
            ...codexHost,
            ...credential,
            name,
            "x",
          ]),
          "refused",
          `${name} ${target}`,
        );
      }
    }
  }
  assert.equal(
    classifyCodex("POST", "/backend-api/codex/responses", [
      ...codexHost,
      "openai-beta",
      "x",
      "originator",
      "codex_cli_rs",
      "x-codex-turn-state",
      "y",
    ]),
    "direct",
  );
});

test("the Codex host accepts only its own placeholder and no x-api-key", () => {
  const target = "/backend-api/codex/responses";
  const refused: string[][] = [
    ["Authorization", "Bearer cog"],
    ["Authorization", codexPlaceholderCredential],
    ["Authorization", `Bearer ${codexPlaceholderCredential} `],
    ["Authorization", `Bearer ${codexPlaceholderCredential}x`],
    ["Authorization", `bearer ${codexPlaceholderCredential}`],
    ["Authorization", "Bearer real"],
    ["Authorization", "Basic Zm9vOmJhcg=="],
    [...codexBearer, ...codexBearer],
    [...codexBearer, "Authorization", "Bearer real"],
    [...codexBearer, "x-api-key", "k"],
    ["x-api-key", "k"],
  ];
  for (const headers of refused) {
    assert.equal(
      classifyCodex("POST", target, [...codexHost, ...headers]),
      "refused",
      headers.join(" "),
    );
  }
  assert.equal(classifyCodex("POST", target, [...codexHost]), "direct");
});

test("the Codex host is held to the general request rules, and answers its health path itself", () => {
  const target = "/backend-api/codex/responses";
  assert.equal(classifyCodex("TRACE", target), "refused");
  assert.equal(classifyCodex("POST", "http://chatgpt.com/x"), "refused");
  assert.equal(classifyCodex("POST", "*"), "refused");
  assert.equal(
    classifyCodex("POST", target, [...codexHost, ...codexHost]),
    "refused",
  );
  assert.equal(classifyCodex("POST", target, []), "refused");
  assert.equal(
    classifyCodex("GET", target, [
      ...codexHost,
      "Transfer-Encoding",
      "chunked",
    ]),
    "refused",
  );
  assert.equal(
    classifyCodex("POST", target, [
      ...codexHost,
      "Content-Length",
      "1",
      "Transfer-Encoding",
      "chunked",
    ]),
    "refused",
  );
  assert.equal(
    classifyCodex("POST", target, [
      ...codexHost,
      ...codexBearer,
      "Connection",
      "authorization",
    ]),
    "refused",
  );
  assert.equal(classifyCodex("GET", "/__cog__/health"), "health");
  assert.equal(classifyCodex("GET", "/__cog__/pool"), "direct");
});

test("the Codex account header is added right after the replaced Authorization line, and only for a lent request", () => {
  const incoming = [
    "Host",
    "chatgpt.com",
    "x-a",
    "1",
    "aUtHoRiZaTiOn",
    `Bearer ${codexPlaceholderCredential}`,
    "x-b",
    "2",
    "Connection",
    "close",
  ];
  assert.deepEqual(modelRequestHeaders(incoming, new Secret("ACCESS"), "ID"), [
    "Host",
    "chatgpt.com",
    "x-a",
    "1",
    "aUtHoRiZaTiOn",
    "Bearer ACCESS",
    "chatgpt-account-id",
    "ID",
    "x-b",
    "2",
  ]);
  assert.deepEqual(modelRequestHeaders(incoming, new Secret("ACCESS")), [
    "Host",
    "chatgpt.com",
    "x-a",
    "1",
    "aUtHoRiZaTiOn",
    "Bearer ACCESS",
    "x-b",
    "2",
  ]);
  assert.deepEqual(modelRequestHeaders(incoming.slice(0, 4), null, "ID"), [
    "Host",
    "chatgpt.com",
    "x-a",
    "1",
  ]);
});

test("a Codex refusal has the provider's error shape, with a message and a type and no code", () => {
  const refusal = codexRefusal("no way");
  assert.deepEqual(refusal.headers, { "content-type": "application/json" });
  assert.deepEqual(JSON.parse(refusal.body), {
    error: { message: "cog gateway: no way", type: "cog_gateway" },
  });
  assert.deepEqual(JSON.parse(codexError("m")), {
    error: { message: "m", type: "cog_gateway" },
  });
});

function scanWhole(body: string): string | null | undefined {
  return new ModelScanner().push(Buffer.from(body));
}

function scanBytes(body: string): string | null {
  const scanner = new ModelScanner();
  for (const byte of Buffer.from(body)) {
    const found = scanner.push(Uint8Array.of(byte));
    if (found !== undefined) {
      return found;
    }
  }
  return scanner.end();
}

test("the scanner finds the top-level model wherever it is among the members, and stops reading there", () => {
  for (const [body, model] of [
    ['{"model":"claude-fable-5-2","messages":[]}', "claude-fable-5-2"],
    [' \r\n\t{ "model" : "m" }', "m"],
    [
      '{"max_tokens":1024,"stream":true,"temperature":0.5,"metadata":null,"model":"m"}',
      "m",
    ],
    [
      '{"messages":[{"role":"user","content":"say \\"model\\": \\"x\\" {[}]"}],"system":"}","model":"m"}',
      "m",
    ],
    [
      '{"nested":{"model":"inner","a":[{"model":"x"}]},"model":"outer"}',
      "outer",
    ],
    ['{"mod\\u0065l":"m"}', "m"],
    ['{"\\u006d\\u006f\\u0064\\u0065\\u006c":"m"}', "m"],
    ['{"model":"claude-\\u0066able"}', "claude-fable"],
    ['{"model":"one","model":"two"}', "one"],
    ['{"model":"é"}', "é"],
    [`{"model":"${"x".repeat(256)}"}`, "x".repeat(256)],
  ] as const) {
    assert.equal(scanWhole(body), model, body);
    assert.equal(scanBytes(body), model, body);
    assert.equal(scanWhole(`${body}garbage that is never read`), model, body);
  }
});

test("a body that names no model in a string, or is not a JSON object, has none", () => {
  for (const body of [
    "",
    "{}",
    " { } ",
    "[]",
    '"model"',
    '\u{FEFF}{"model":"m"}',
    '{"messages":[]}',
    '{"model":null}',
    '{"model":7}',
    '{"model":["m"]}',
    '{"model":{"id":"m"}}',
    '{"Model":"m"}',
    '{"model ":"m"}',
    `{"model":"${"x".repeat(257)}"}`,
    '{"model":"a\u{1}b"}',
    '{"a" "model":"m"}',
    '{"a":1 "model":"m"}',
    '{,"model":"m"}',
  ]) {
    assert.equal(scanBytes(body), null, body);
  }
  assert.equal(scanBytes(`{"${"k".repeat(100)}":1,"model":"m"}`), "m");
});

test("the scanner waits for more of a body that has not yet reached the model", () => {
  const scanner = new ModelScanner();
  assert.equal(
    scanner.push(Buffer.from('{"messages":[{"content":"')),
    undefined,
  );
  assert.equal(scanner.push(Buffer.from('x"}],"model":"cla')), undefined);
  assert.equal(scanner.push(Buffer.from('ude"')), "claude");
  assert.equal(scanner.push(Buffer.from("anything")), "claude");
  assert.equal(scanner.end(), "claude");
  const cut = new ModelScanner();
  assert.equal(cut.push(Buffer.from('{"model":"cla')), undefined);
  assert.equal(cut.end(), null);
});

test("a request names the advisor tool when an anthropic-beta header lists one of its betas, in any spelling of the header's name", () => {
  for (const [headers, names] of [
    [["anthropic-beta", "advisor-tool-2026-03-01"], true],
    [["Anthropic-Beta", "fast-mode-2026-02-01, Advisor-Tool-2026-03-01"], true],
    [
      [
        "anthropic-beta",
        "fast-mode-2026-02-01",
        "anthropic-beta",
        "advisor-tool-2026-09-01",
      ],
      true,
    ],
    [["anthropic-beta", "fast-mode-2026-02-01"], false],
    [["anthropic-beta", "no-advisor-tool-2026-03-01"], false],
    [["x-anthropic-beta", "advisor-tool-2026-03-01"], false],
    [[], false],
  ] as const) {
    assert.equal(namesAdvisor(headers), names, headers.join(" "));
  }
});
