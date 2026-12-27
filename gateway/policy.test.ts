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
import { afterEach, mock, spyOn, test } from "bun:test";
import {
  authorize,
  classify,
  denial,
  graphqlRepository,
  inspectedBody,
  isBlockedResponseHeader,
  isHealthCheck,
  isValidRefName,
  namesGitHubHost,
  parseGrant,
  parseGrants,
  parsePushCommands,
  PolicyError,
  pullRequest,
  requireNoGetOrHeadBody,
  rewriteLinks,
  type Classification,
  type InspectedBody,
  PushDenied,
  PushParser,
} from "./policy.ts";

afterEach(() => {
  mock.restore();
});

const id = "01234567-89ab-4cde-8fab-0123456789ab";
const old = "1".repeat(40);
const next = "2".repeat(40);

function packet(line: string): Buffer {
  const body = Buffer.from(line);
  return Buffer.concat([
    Buffer.from((body.length + 4).toString(16).padStart(4, "0")),
    body,
  ]);
}

function push(...lines: string[]): Buffer {
  return Buffer.concat([...lines.map(packet), Buffer.from("0000PACK")]);
}

function pushDenial(body: Uint8Array): PushDenied {
  try {
    parsePushCommands(body, id);
  } catch (error) {
    assert.ok(error instanceof PushDenied);
    return error;
  }
  assert.fail("push was not denied");
}

function sideband(report: Uint8Array): Buffer {
  const bytes = Buffer.from(report);
  const payload: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const size = Number.parseInt(
      bytes.subarray(offset, offset + 4).toString(),
      16,
    );
    if (size === 0) {
      assert.equal(offset + 4, bytes.length);
      return Buffer.concat(payload);
    }
    assert.ok(size <= 65_520);
    assert.equal(bytes[offset + 4], 1);
    payload.push(bytes.subarray(offset + 5, offset + size));
    offset += size;
  }
}

test("a batch with another destination is denied before any ref can be forwarded", () => {
  const body = push(
    `${old} ${next} refs/heads/cog/${id}/one\0report-status\n`,
    `${old} ${next} refs/heads/main\n`,
  );
  assert.throws(() => parsePushCommands(body, id), /outside this VM/);
});

test("denied ref updates are reported in the status format the client requested", () => {
  const commands = (capabilities: string): Buffer =>
    push(
      `${old} ${next} refs/heads/cog/${id}/one\0${capabilities}`,
      `${old} ${next} refs/heads/main`,
      `${old} ${next} refs/tags/v1`,
      `${old} ${"0".repeat(40)} refs/heads/cog/${id}/gone`,
    );
  const report = Buffer.concat([
    packet("unpack ok\n"),
    packet(
      `ng refs/heads/cog/${id}/one another ref update in this push is denied\n`,
    ),
    packet(
      `ng refs/heads/main push destination is outside this VM's cog namespace; allowed namespace: cog/${id}/*\n`,
    ),
    packet(
      `ng refs/tags/v1 push destination is outside this VM's cog namespace; allowed namespace: cog/${id}/*\n`,
    ),
    packet(`ng refs/heads/cog/${id}/gone branch deletion is denied\n`),
    Buffer.from("0000"),
  ]);
  for (const capabilities of [
    " report-status agent=git/2.56.0",
    " report-status-v2 quiet object-format=sha1",
  ]) {
    const denied = pushDenial(commands(capabilities));
    assert.equal(
      denied.message,
      `push destination is outside this VM's cog namespace; allowed namespace: cog/${id}/*`,
    );
    assert.deepEqual(denied.report, new Uint8Array(report));
  }
  const multiplexed = pushDenial(
    commands(" report-status-v2 side-band-64k quiet"),
  ).report;
  assert.ok(multiplexed);
  assert.deepEqual(sideband(multiplexed), report);
  assert.equal(
    pushDenial(commands(" side-band-64k agent=git/2.56.0")).report,
    null,
  );
  assert.equal(
    pushDenial(commands(" report-status-v2side-band-64k")).report,
    null,
  );
});

test("a sideband report larger than one packet is split across packets", () => {
  const refs = Array.from(
    { length: 1000 },
    (_, index) => `refs/heads/denied/${String(index).padStart(60, "0")}`,
  );
  const report = pushDenial(
    push(
      ...refs.map(
        (ref, index) =>
          `${old} ${next} ${ref}${index === 0 ? "\0report-status side-band-64k" : ""}`,
      ),
    ),
  ).report;
  assert.ok(report);
  const plain = sideband(report).toString();
  assert.ok(plain.length > 65_515);
  assert.ok(plain.startsWith("000eunpack ok\n"));
  assert.ok(
    plain.endsWith(
      `${refs.at(-1) ?? ""} push destination is outside this VM's cog namespace; allowed namespace: cog/${id}/*\n0000`,
    ),
  );
});

test("a push naming one destination twice is denied without a report", () => {
  for (const ref of [`refs/heads/cog/${id}/one`, "refs/heads/main"]) {
    assert.throws(
      () =>
        parsePushCommands(
          push(
            `${old} ${next} ${ref}\0report-status`,
            `${old} ${next} refs/heads/cog/${id}/two`,
            `${next} ${old} ${ref}`,
          ),
          id,
        ),
      (error: unknown) =>
        error instanceof Error &&
        !(error instanceof PushDenied) &&
        error.message === "duplicate Git push destination",
    );
  }
});

test("a denial waits for the full command list", () => {
  assert.equal(
    parsePushCommands(
      packet(`${old} ${next} refs/heads/main\0report-status\n`),
      id,
    ),
    null,
  );
});

test("denials reach git as text and gh as a JSON message", () => {
  for (const target of [
    "/shields/dotfiles.git/info/refs?service=git-receive-pack",
    "/shields/dotfiles/info/refs?service=git-upload-pack",
    "/shields/dotfiles.git/git-upload-pack",
    "/shields/dotfiles.git/git-receive-pack",
  ]) {
    for (const host of [
      "github.com",
      "github.com.",
      "github.com..",
      "GitHub.com",
    ]) {
      assert.deepEqual(denial(host, target, "no", "request-1"), {
        contentType: "text/plain; charset=utf-8",
        body: "no\nrequest ID: request-1\n",
      });
    }
  }
  assert.deepEqual(
    denial("github.com", "/shields/dotfiles.git/git-receive-pack", "no", null),
    { contentType: "text/plain; charset=utf-8", body: "no\n" },
  );
  for (const [host, target] of [
    ["api.github.com", "/repos/shields/dotfiles/issues"],
    ["api.github.com", "/repos/shields/dotfiles/info/refs"],
    ["github.com", "/shields/dotfiles/pulls"],
    ["github.com", "/shields/dotfiles/pulls?next=/info/refs"],
    ["api.github.com.", "/repos/shields/dotfiles/info/refs"],
  ] as const) {
    const response = denial(host, target, "no", "request-1");
    assert.equal(response.contentType, "application/json");
    assert.deepEqual(JSON.parse(response.body), {
      message: "no",
      request_id: "request-1",
    });
  }
});

test("cog branch creation and force updates are both accepted", () => {
  const created = push(
    `${"0".repeat(40)} ${next} refs/heads/cog/${id}/new\0report-status\n`,
  );
  const forced = push(
    `${old} ${next} refs/heads/cog/${id}/new\0report-status\n`,
  );
  assert.deepEqual(parsePushCommands(created, id)?.refs, [
    `refs/heads/cog/${id}/new`,
  ]);
  assert.deepEqual(parsePushCommands(new Uint8Array(created), id)?.refs, [
    `refs/heads/cog/${id}/new`,
  ]);
  assert.deepEqual(parsePushCommands(forced, id)?.refs, [
    `refs/heads/cog/${id}/new`,
  ]);
});

test("a push destination that Git would refuse as a ref name is denied, and every other cog branch name is accepted", () => {
  const command = (name: string): Buffer =>
    push(`${old} ${next} refs/heads/cog/${id}/${name}\0report-status\n`);
  for (const name of [
    "one",
    "fix-123",
    "a/b/c",
    "v1.2.3",
    "feature_x",
    "UPPER",
    "café",
    "a#b",
    "a+b",
    "a=b,c",
    "a%2e%2e",
    "a@b",
    "@",
    "a{b}",
    "-lead",
    "a.lockx",
    "a.lock.b",
    "a./b",
    "a\u{85}b",
  ]) {
    assert.deepEqual(
      parsePushCommands(command(name), id)?.refs,
      [`refs/heads/cog/${id}/${name}`],
      JSON.stringify(name),
    );
  }
  for (const name of [
    "",
    "../../main",
    "..",
    "a/..",
    "a/../b",
    "a..b",
    ".",
    "./x",
    "a//b",
    "/a",
    "a/",
    ".hidden",
    "a/.hidden",
    "a.lock",
    "a.lock/b",
    ".lock",
    "a.",
    "a@{b",
    "a~b",
    "a^b",
    "a:b",
    "a?b",
    "a*b",
    "a[b",
    String.raw`a\b`,
    "a\u{1}b",
    "a\u{7F}b",
  ]) {
    assert.throws(
      () => parsePushCommands(command(name), id),
      /push destination is not a valid Git ref name/,
      JSON.stringify(name),
    );
  }
  assert.throws(
    () =>
      classify(
        {
          host: "github.com",
          method: "POST",
          target: "/shields/dotfiles.git/git-receive-pack",
          body: command("../../main"),
        },
        id,
      ),
    /not a valid Git ref name/,
  );
  assert.throws(
    () => parsePushCommands(push(`${old} ${next} refs/heads/ma..in\n`), id),
    /not a valid Git ref name/,
  );
  for (const ref of ["refs/heads/a b", "refs/heads/a\tb", "refs/heads/a\nb"]) {
    assert.equal(isValidRefName(ref), false, JSON.stringify(ref));
  }
});

test("branch deletion, push options, and incomplete commands are denied", () => {
  assert.throws(
    () =>
      parsePushCommands(
        push(
          `${old} ${"0".repeat(40)} refs/heads/cog/${id}/new\0report-status\n`,
        ),
        id,
      ),
    /deletion/,
  );
  for (const capabilities of ["push-options", "report-status push-options=1"]) {
    assert.throws(
      () =>
        parsePushCommands(
          push(`${old} ${next} refs/heads/cog/${id}/new\0${capabilities}\n`),
          id,
        ),
      /options/,
    );
  }
  assert.throws(
    () =>
      parsePushCommands(
        push(
          `${old} ${next} refs/heads/cog/${id}/new\0report-status\0 push-options\n`,
        ),
        id,
      ),
    /capabilities/,
  );
  assert.throws(
    () =>
      parsePushCommands(
        push(
          `${old} ${next} refs/heads/cog/${id}/one\0report-status\n`,
          `${old} ${next} refs/heads/cog/${id}/two\0push-options\n`,
        ),
        id,
      ),
    /capabilities/,
  );
  assert.equal(
    parsePushCommands(
      packet(`${old} ${next} refs/heads/cog/${id}/new\0report-status\n`),
      id,
    ),
    null,
  );
});

test("a lone flush packet is classified as a push probe", () => {
  const probe = Buffer.from("0000");
  assert.equal(parsePushCommands(probe, id), null);
  assert.throws(() => parsePushCommands(push(), id), /no ref updates/);
  for (const target of [
    "/shields/dotfiles.git/git-receive-pack",
    "/shields/dotfiles/git-receive-pack",
  ]) {
    assert.deepEqual(
      classify({ host: "github.com", method: "POST", target, body: probe }, id),
      { repository: "shields/dotfiles", operation: "git.push", refs: [] },
    );
  }
  assert.throws(
    () =>
      classify(
        {
          host: "github.com",
          method: "POST",
          target: "/shields/dotfiles.git/git-receive-pack",
          body: push(),
        },
        id,
      ),
    /no ref updates/,
  );
});

test("a push from a shallow clone lists its shallow commits before the commands", () => {
  const shallow = `shallow ${"3".repeat(40)}\n`;
  const command = `${old} ${next} refs/heads/cog/${id}/new\0report-status\n`;
  const receivePack = (body: Buffer): Classification =>
    classify(
      {
        host: "github.com",
        method: "POST",
        target: "/shields/dotfiles.git/git-receive-pack",
        body,
      },
      id,
    );
  assert.deepEqual(receivePack(push(shallow, command)), {
    repository: "shields/dotfiles",
    operation: "git.push",
    refs: [`refs/heads/cog/${id}/new`],
  });
  const sha256 = (digit: string): string => digit.repeat(64);
  assert.deepEqual(
    parsePushCommands(
      push(
        `shallow ${sha256("3")}\n`,
        `shallow ${sha256("4")}`,
        `${sha256("0")} ${sha256("2")} refs/heads/cog/${id}/new\0report-status\n`,
        `${sha256("1")} ${sha256("2")} refs/heads/cog/${id}/other\n`,
      ),
      id,
    )?.refs,
    [`refs/heads/cog/${id}/new`, `refs/heads/cog/${id}/other`],
  );
  assert.equal(parsePushCommands(packet(shallow), id), null);
  assert.throws(() => receivePack(packet(shallow)), /incomplete/);
  assert.throws(() => receivePack(push(shallow)), /no ref updates/);
  assert.throws(
    () => receivePack(push(shallow, `${old} ${next} refs/heads/main\n`)),
    /outside this VM/,
  );
  assert.throws(
    () =>
      receivePack(
        push(
          shallow,
          `${old} ${next} refs/heads/cog/${id}/new\0push-options\n`,
        ),
      ),
    /options/,
  );
  for (const line of [
    `shallow ${"3".repeat(40)}\0report-status\n`,
    `shallow ${"3".repeat(39)}\n`,
    `shallow ${"3".repeat(41)}\n`,
    `shallow ${"A".repeat(40)}\n`,
    `shallow  ${"3".repeat(40)}\n`,
    `shallow ${"3".repeat(40)}\n\n`,
  ]) {
    assert.throws(
      () => receivePack(push(line, command)),
      /unsupported Git push command/,
      JSON.stringify(line),
    );
  }
  assert.throws(
    () => receivePack(push(command, shallow)),
    /unsupported Git push command/,
  );
});

test("a push parsed in pieces is judged as it would be whole", () => {
  const command = (name: string, capabilities = ""): string =>
    `${old} ${next} refs/heads/cog/${id}/${name}${capabilities}\n`;
  const outcome = (parse: () => unknown): unknown => {
    try {
      return parse();
    } catch (error) {
      assert.ok(error instanceof Error);
      return {
        name: error.name,
        message: error.message,
        report: error instanceof PushDenied ? error.report : undefined,
      };
    }
  };
  for (const body of [
    push(command("one", "\0report-status side-band-64k"), command("two")),
    push(
      `shallow ${"3".repeat(40)}\n`,
      `shallow ${"4".repeat(40)}\n`,
      command("one", "\0report-status"),
    ),
    push(command("one", "\0report-status"), `${old} ${next} refs/heads/main\n`),
    push(command("one", "\0report-status"), command("two"), command("one")),
    push(command("one", "\0push-options")),
    push(command("one", "\0report-status"), command("two", "\0quiet")),
    push(command("one", "\0report-status"), "not a command\n"),
    Buffer.from("0000"),
    Buffer.concat([Buffer.from("0000"), push(command("one"))]),
    Buffer.from("zzzz0000"),
    Buffer.from("0003"),
    Buffer.from("fff1"),
  ]) {
    for (const step of [1, 2, 3, 7, 40]) {
      const parser = new PushParser(id);
      for (let length = 0; length < body.length;) {
        length = Math.min(length + step, body.length);
        const prefix = body.subarray(0, length);
        const resumed = outcome(() => parser.parse(prefix));
        assert.deepEqual(
          resumed,
          outcome(() => parsePushCommands(prefix, id)),
          `${String(length)} bytes in steps of ${String(step)}`,
        );
        if (resumed !== null) {
          break;
        }
      }
    }
  }
});

test("a push fed a few bytes at a time has each packet parsed once", () => {
  const packets = 40;
  const body = push(
    ...Array.from(
      { length: packets },
      (_, index) =>
        `${old} ${next} refs/heads/cog/${id}/${String(index)}${index === 0 ? "\0report-status" : ""}\n`,
    ),
  );
  const decode = spyOn(TextDecoder.prototype, "decode");
  const parser = new PushParser(id);
  const step = 4;
  let steps = 0;
  let parsed = null;
  for (let length = step; parsed === null; length += step) {
    parsed = parser.parse(body.subarray(0, length));
    steps += 1;
  }
  assert.equal(parsed.refs.length, packets);
  assert.equal(parsed.bytes, body.length - 4);
  assert.ok(
    decode.mock.calls.length < 2 * steps,
    `${String(decode.mock.calls.length)} decodes in ${String(steps)} steps`,
  );
});

test("GraphQL allows one scoped query and rejects mutation and cross-repository reads", () => {
  const body = Buffer.from(
    JSON.stringify({
      query:
        "query($o:String!,$n:String!){repository(owner:$o,name:$n){name pullRequests(first:1){nodes{title}}}}",
      variables: { o: "Shields", n: "Dotfiles" },
    }),
  );
  assert.equal(graphqlRepository(body), "shields/dotfiles");
  assert.throws(
    () =>
      graphqlRepository(
        Buffer.from(
          JSON.stringify({
            query: "mutation{createIssue(input:{}){clientMutationId}}",
          }),
        ),
      ),
    /only GraphQL queries/,
  );
  assert.throws(
    () =>
      graphqlRepository(
        Buffer.from(
          JSON.stringify({
            query:
              '{a:repository(owner:"a",name:"x"){name} b:repository(owner:"b",name:"y"){name}}',
          }),
        ),
      ),
    /exactly one repository/,
  );
});

test("GraphQL accepts gh's interactive repository discovery query", () => {
  const query = `
    fragment repo on Repository {
      id
      databaseId
      name
      owner { login }
      viewerPermission
      defaultBranchRef { name }
      isPrivate
    }
    query RepositoryNetwork {
      viewer { login }
      repo_000: repository(owner: "shields", name: "dotfiles") {
        ...repo
        parent { ...repo }
      }
    }
  `;
  for (const variables of [undefined, null, {}]) {
    assert.equal(
      graphqlRepository(Buffer.from(JSON.stringify({ query, variables }))),
      "shields/dotfiles",
    );
  }
  for (const variables of [[], "", "{}", 0, false]) {
    assert.throws(
      () =>
        graphqlRepository(Buffer.from(JSON.stringify({ query, variables }))),
      /invalid GraphQL variables/,
    );
  }
});

test("GraphQL viewer reads allow only the login alongside one repository", () => {
  const repository = 'repository(owner:"shields",name:"dotfiles"){name}';
  const body = (query: string): Buffer =>
    Buffer.from(JSON.stringify({ query, variables: null }));
  assert.equal(
    graphqlRepository(
      body(`query { ${repository} me:viewer { ...identity } }
        fragment identity on User { username:login }`),
    ),
    "shields/dotfiles",
  );
  for (const query of [
    `{ ${repository} viewer { login repositories(first:1) { nodes { name } } } }`,
    `{ ${repository} viewer { login:repositories(first:1) { nodes { name } } } }`,
    `{ ${repository} viewer { ... on User { organizations(first:1) { nodes { name } } } } }`,
    `query { ${repository} viewer { ...identity } }
      fragment identity on User { repositories(first:1) { nodes { name } } }`,
    `{ ${repository} user(login:"shields") { login } }`,
  ]) {
    assert.throws(() => graphqlRepository(body(query)), /unsupported GraphQL/);
  }
  assert.throws(
    () => graphqlRepository(body("{ viewer { login } }")),
    /exactly one repository/,
  );
  assert.throws(
    () =>
      graphqlRepository(
        body(`{ ${repository} viewer { login }
          other:repository(owner:"other",name:"repo"){name} }`),
      ),
    /exactly one repository/,
  );
});

const repositoryField = 'repository(owner:"shields",name:"dotfiles"){name}';
const graphqlBody = (query: string): Buffer =>
  Buffer.from(JSON.stringify({ query }));

test("classify expands each fragment of a deeply nested chain once", () => {
  const spread = (name: string, count: number): string =>
    `...${name} `.repeat(count);
  const depth = 10;
  const chain = Array.from({ length: depth }, (_, level) =>
    level < depth - 1
      ? `fragment F${String(level)} on Query { ${spread(`F${String(level + 1)}`, 10)} }`
      : `fragment F${String(level)} on Query { ${repositoryField} }`,
  );
  const body = graphqlBody(
    `query { ${spread("F0", 3000)} } ${chain.join("\n")}`,
  );
  const started = performance.now();
  assert.deepEqual(
    classify(
      { host: "api.github.com", method: "POST", target: "/graphql", body },
      id,
    ),
    { repository: "shields/dotfiles", operation: "graphql.read", refs: [] },
  );
  assert.ok(performance.now() - started < 5000, "classification was slow");
});

test("GraphQL accepts a fragment spread on several paths and rejects unknown and recursive ones", () => {
  assert.equal(
    graphqlRepository(
      graphqlBody(`{ ...A ...B viewer { ...C ...C } }
        fragment A on Query { ...D ${repositoryField} }
        fragment B on Query { ...D ...A }
        fragment C on User { login }
        fragment D on Query { __typename }`),
    ),
    "shields/dotfiles",
  );
  assert.equal(
    graphqlRepository(
      graphqlBody(`{ ${repositoryField} viewer { ...A } viewer { ...A ...B } viewer { ...B ...A } }
        fragment A on User { login ...B } fragment B on User { login }`),
    ),
    "shields/dotfiles",
  );
  for (const query of [
    `{ ${repositoryField} ...Missing }`,
    `{ ${repositoryField} ...A } fragment A on Query { ...Missing }`,
    `{ ${repositoryField} ...A } fragment A on Query { ...A }`,
    `{ ${repositoryField} ...A } fragment A on Query { ...B } fragment B on Query { ...A }`,
    `{ ${repositoryField} ...A ...B } fragment A on Query { a } fragment B on Query { ...A ...B }`,
    `{ ${repositoryField} ...A ...B } fragment A on Query { ...B } fragment B on Query { ...A }`,
    `{ ${repositoryField} ...A } fragment A on Query { ... on Query { ...A } }`,
    `{ ${repositoryField} viewer { ...A } } fragment A on User { ...A }`,
    `{ ${repositoryField} viewer { ...A } viewer { ...B } } fragment A on User { login } fragment B on User { ...B }`,
    `{ ${repositoryField} viewer { ...A } viewer { ...C } } fragment A on User { login } fragment C on User { ...A ...D } fragment D on User { ...C }`,
    `{ ${repositoryField} viewer { ...A } viewer { ...A ...Missing } } fragment A on User { login }`,
  ]) {
    assert.throws(
      () => graphqlRepository(graphqlBody(query)),
      /unknown or recursive GraphQL fragment/,
      query,
    );
  }
});

test("GraphQL holds each viewer, and the root, to its own rule for a repeated fragment", () => {
  for (const query of [
    `{ ${repositoryField} ...R viewer { ...R } } fragment R on Query { __typename }`,
    `{ ${repositoryField} viewer { ...A } viewer { ...A name } } fragment A on User { login }`,
    `{ ${repositoryField} viewer { ...A } viewer { ...B } } fragment A on User { login } fragment B on User { ...A name }`,
  ]) {
    assert.throws(
      () => graphqlRepository(graphqlBody(query)),
      /unsupported GraphQL viewer field/,
      query,
    );
  }
  assert.throws(
    () =>
      graphqlRepository(
        graphqlBody(
          `{ ${repositoryField} viewer { ...A } ...A } fragment A on User { login }`,
        ),
      ),
    /unsupported GraphQL root field/,
  );
});

test("GraphQL viewer selections expand a shared fragment once", () => {
  const add = spyOn(Set.prototype, "add");
  const additions = (viewers: number): number => {
    add.mockClear();
    graphqlRepository(
      graphqlBody(`{ ${repositoryField} ${"viewer { ...F } ".repeat(viewers)} }
        fragment F on User { login }`),
    );
    return add.mock.calls.length;
  };
  assert.equal(additions(100), additions(1));
});

test("REST reads can be anonymous and API writes have no classification", () => {
  const read = classify(
    {
      host: "api.github.com",
      method: "GET",
      target: "/repos/Shields/Dotfiles/pulls/1",
    },
    id,
  );
  assert.equal(read.repository, "shields/dotfiles");
  assert.equal(read.operation, "api.read");
  assert.equal(
    classify(
      {
        host: "api.github.com",
        method: "GET",
        target: "/__cog__/health",
      },
      id,
    ).operation,
    "public.read",
  );
  assert.equal(
    classify({ host: "api.github.com", method: "GET", target: "/user" }, id)
      .operation,
    "identity.read",
  );
  assert.doesNotThrow(() => {
    authorize({ read: true, pushCogBranches: false }, read.operation);
  });
  assert.equal(authorize(null, read.operation), "anonymous");
  for (const [method, target] of [
    ["POST", "/repos/shields/dotfiles/git/refs"],
    ["POST", "/repos/shields/dotfiles/issues"],
    ["POST", "/repos/shields/dotfiles/issues/1/comments"],
    ["PATCH", "/repos/shields/dotfiles/pulls/1"],
    ["POST", "/repos/shields/dotfiles/pulls/1/reviews"],
    ["PUT", "/repos/shields/dotfiles/pulls/1/merge"],
    ["PUT", "/repos/shields/dotfiles/pulls/1/update-branch"],
  ] as const) {
    assert.throws(
      () => classify({ host: "api.github.com", method, target }, id),
      { name: "PolicyError", message: "unsupported GitHub API operation" },
      `${method} ${target}`,
    );
  }
  assert.throws(() => {
    authorize({ read: true, pushCogBranches: false }, "git.push");
  }, /not granted/);
  assert.doesNotThrow(() => {
    authorize({ read: true, pushCogBranches: true }, "git.push");
  });
});

test("REST pagination links name the requested repository instead of its ID", () => {
  const read = classify(
    {
      host: "api.github.com",
      method: "GET",
      target: "/repos/Cli/CLI/issues?per_page=1",
    },
    id,
  );
  const link = (repository: string): string =>
    [
      `<https://api.github.com/${repository}/issues?per_page=1&after=Y3Vy%3D&page=2>; rel="next"`,
      `<https://api.github.com/${repository}/issues?per_page=1&page=1&before=Y3Vy%3D>; rel="prev"`,
      `<https://api.github.com/${repository}?page=3>; rel="last"`,
      `<https://api.github.com/${repository}>; rel="first"`,
    ].join(", ");
  const rewritten = rewriteLinks(link("repositories/212613049"), read);
  assert.equal(rewritten, link("repos/cli/cli"));
  const targets = [
    ...rewritten.matchAll(/<https:\/\/api\.github\.com([^>]+)>/g),
  ].map((match) => match[1] ?? "");
  assert.equal(targets.length, 4);
  for (const target of targets) {
    assert.deepEqual(
      classify({ host: "api.github.com", method: "GET", target }, id),
      read,
    );
  }
  for (const unchanged of [
    '<https://api.github.com/repositories?since=369>; rel="next"',
    '<https://api.github.com/repositories/12x/issues?page=2>; rel="next"',
    '<https://uploads.github.com/repositories/1/issues?page=2>; rel="next"',
    '<https://api.github.com/user/repos?page=2>; rel="next"',
  ]) {
    assert.equal(rewriteLinks(unchanged, read), unchanged);
  }
  for (const other of [
    { repository: "cli/cli", operation: "identity.read", refs: [] },
    { repository: "cli/cli", operation: "graphql.read", refs: [] },
    { repository: "cli/cli", operation: "public.read", refs: [] },
    { repository: null, operation: "api.read", refs: [] },
  ] satisfies Classification[]) {
    assert.equal(
      rewriteLinks(link("repositories/212613049"), other),
      link("repositories/212613049"),
    );
  }
  assert.throws(
    () =>
      classify(
        {
          host: "api.github.com",
          method: "GET",
          target: "/repositories/212613049/issues?page=2",
        },
        id,
      ),
    /unsupported/,
  );
});

test("anonymous access covers repository reads without granting writes or identity", () => {
  for (const operation of ["git.read", "api.read", "public.read"] as const) {
    assert.equal(authorize(null, operation), "anonymous");
    assert.equal(
      authorize({ read: false, pushCogBranches: true }, operation),
      "anonymous",
    );
  }
  for (const operation of [
    "git.push",
    "graphql.read",
    "identity.read",
    "pull.create",
  ] as const) {
    assert.throws(() => authorize(null, operation), /not granted/);
  }
  assert.equal(
    authorize({ read: true, pushCogBranches: false }, "api.read"),
    "authenticated",
  );
  assert.equal(
    authorize({ read: true, pushCogBranches: true }, "public.read"),
    "anonymous",
  );
});

test("Git discovery separates fetches from pushes with and without a .git suffix", () => {
  for (const repository of ["shields/dotfiles", "octocat/Hello-World"]) {
    for (const suffix of ["", ".git"]) {
      for (const service of ["git-upload-pack", "git-receive-pack"]) {
        const classification = classify(
          {
            host: "github.com",
            method: "GET",
            target: `/${repository}${suffix}/info/refs?service=${service}`,
          },
          id,
        );
        assert.equal(classification.repository, repository.toLowerCase());
        assert.equal(
          classification.operation,
          service === "git-upload-pack" ? "git.read" : "git.push",
        );
        if (service === "git-upload-pack") {
          assert.equal(authorize(null, classification.operation), "anonymous");
        } else {
          assert.throws(
            () => authorize(null, classification.operation),
            /not granted/,
          );
          assert.throws(
            () =>
              authorize(
                { read: true, pushCogBranches: false },
                classification.operation,
              ),
            /not granted/,
          );
        }
      }
      assert.equal(
        classify(
          {
            host: "github.com",
            method: "POST",
            target: `/${repository}${suffix}/git-upload-pack`,
          },
          id,
        ).operation,
        "git.read",
      );
    }
  }
  assert.throws(
    () =>
      classify(
        {
          host: "github.com",
          method: "GET",
          target: "/shields/dotfiles.git/info/refs?service=other",
        },
        id,
      ),
    /unsupported/,
  );
});

test("repository web pages are always anonymous and accept only reads", () => {
  for (const target of [
    "/shields/dotfiles",
    "/shields/dotfiles/blob/main/README.md",
    "/shields/dotfiles/releases/download/v1/archive.zip",
    "/shields/dotfiles/archive/refs/heads/main.zip",
    "/shields/dotfiles/issues/1",
  ]) {
    for (const method of ["GET", "HEAD"]) {
      assert.deepEqual(classify({ host: "github.com", method, target }, id), {
        repository: "shields/dotfiles",
        operation: "public.read",
        refs: [],
      });
    }
    assert.throws(
      () => classify({ host: "github.com", method: "POST", target }, id),
      /unsupported/,
    );
  }
});

test("the health path is the only public read without a repository, however the target spells it", () => {
  for (const target of [
    "/__cog__/health",
    "/x/../__cog__/health",
    "/__cog__/./health",
  ]) {
    assert.deepEqual(
      classify({ host: "api.github.com", method: "GET", target }, id),
      { repository: null, operation: "public.read", refs: [] },
      target,
    );
  }
  for (const [host, target] of [
    ["github.com", "/shields/dotfiles"],
    ["github.com", "/shields/dotfiles/issues/1"],
    ["github.com", "/shields/dotfiles/../dotfiles"],
  ] as const) {
    assert.equal(
      classify({ host, method: "GET", target }, id).repository,
      "shields/dotfiles",
      target,
    );
  }
});

test("only a GET or HEAD that announces a body is refused", () => {
  for (const [method, transferEncoding, contentLength, refused] of [
    ["GET", undefined, undefined, false],
    ["GET", null, null, false],
    ["GET", undefined, "", false],
    ["GET", undefined, "0", false],
    ["GET", undefined, "00", false],
    ["GET", undefined, "5", true],
    ["get", undefined, "5", true],
    ["HEAD", null, "1", true],
    ["GET", undefined, "5, 5", true],
    ["HEAD", null, "0, 5", true],
    ["GET", undefined, "abc", true],
    ["GET", undefined, "-1", true],
    ["GET", undefined, "5e-999", true],
    ["GET", "chunked", undefined, true],
    ["HEAD", "chunked", null, true],
    ["GET", "", undefined, true],
    ["HEAD", "", null, true],
    ["POST", "chunked", "5", false],
    ["PUT", undefined, "5", false],
  ] as const) {
    const label = `${method} ${String(transferEncoding)} ${String(contentLength)}`;
    if (refused) {
      assert.throws(
        () => {
          requireNoGetOrHeadBody(method, transferEncoding, contentLength);
        },
        {
          name: "PolicyError",
          message: "GET and HEAD requests must not have a body",
        },
        label,
      );
    } else {
      assert.doesNotThrow(() => {
        requireNoGetOrHeadBody(method, transferEncoding, contentLength);
      }, label);
    }
  }
});

test("only the health path classifies as a health check", () => {
  assert.equal(
    isHealthCheck(
      classify(
        {
          host: "api.github.com",
          method: "GET",
          target: "/__cog__/health",
        },
        id,
      ),
    ),
    true,
  );
  for (const [host, method, target] of [
    ["github.com", "GET", "/shields/dotfiles"],
    ["api.github.com", "GET", "/repos/shields/dotfiles"],
    ["api.github.com", "GET", "/user"],
  ] as const) {
    assert.equal(
      isHealthCheck(classify({ host, method, target }, id)),
      false,
      target,
    );
  }
});

test("hop-by-hop response headers and cookies are blocked, and the rest are relayed", () => {
  for (const name of [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "set-cookie",
  ]) {
    assert.equal(isBlockedResponseHeader(name), true, name);
  }
  for (const name of ["content-length", "content-type", "etag", "link"]) {
    assert.equal(isBlockedResponseHeader(name), false, name);
  }
});

test("a request target is a path on the requested host and never names an authority", () => {
  for (const [host, target] of [
    [
      "github.com",
      "//attacker:ghp_token@github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack",
    ],
    ["github.com", "//ghp_token@github.com/octocat/Hello-World"],
    ["github.com", "//:ghp_token@github.com/octocat/Hello-World"],
    ["github.com", "//%61ttacker:%74oken@github.com:443/octocat/Hello-World"],
    [
      "github.com",
      String.raw`/\attacker:ghp_token@github.com/octocat/Hello-World`,
    ],
    ["github.com", "///attacker:ghp_token@github.com/octocat/Hello-World"],
    ["github.com", "/\t/attacker:ghp_token@github.com/octocat/Hello-World"],
    ["github.com", "/\r\n/github.com/octocat/Hello-World"],
    [
      "api.github.com",
      "//attacker:ghp_token@api.github.com/repos/octocat/Hello-World/pulls",
    ],
    ["github.com", "//github.com/octocat/Hello-World"],
    ["github.com", "//GitHub.com:443/octocat/Hello-World"],
    ["github.com", String.raw`/\github.com/octocat/Hello-World`],
    ["github.com", "//evil.example/octocat/Hello-World"],
    ["github.com", "//github.com@evil.example/octocat/Hello-World"],
    ["github.com", "https://github.com/octocat/Hello-World"],
    ["github.com", "octocat/Hello-World"],
    ["github.com", ""],
  ] as const) {
    assert.throws(
      () => classify({ host, method: "GET", target }, id),
      /request target must stay on its GitHub host/,
      target,
    );
  }
  for (const target of [
    "/octocat/Hello-World/blob/main//README.md",
    "/octocat/Hello-World/issues/1?q=//a:b@github.com",
    "/octocat/Hello-World#//a:b@github.com",
  ]) {
    assert.equal(
      classify({ host: "github.com", method: "GET", target }, id).repository,
      "octocat/hello-world",
      target,
    );
  }
});

test("a grant has exactly read true and a boolean pushCogBranches", () => {
  for (const pushCogBranches of [true, false]) {
    const input = { pushCogBranches, read: true };
    const grant = parseGrant(input);
    assert.deepEqual(grant, { read: true, pushCogBranches });
    assert.notEqual(grant, input);
    assert.deepEqual(Object.keys(grant), ["read", "pushCogBranches"]);
  }
});

test("non-objects, arrays, and functions are not grants", () => {
  for (const input of [
    undefined,
    null,
    true,
    0,
    "",
    "read",
    [],
    [true, true],
    [{ read: true, pushCogBranches: true }],
    () => ({ read: true, pushCogBranches: true }),
    Object.assign([], { read: true, pushCogBranches: true }),
    Object.assign(() => 0, { read: true, pushCogBranches: true }),
  ]) {
    assert.equal(parseGrant(input), null);
  }
});

test("a grant with a missing, extra, or mistyped field is rejected", () => {
  const rejected: unknown[] = [
    {},
    { read: true },
    { pushCogBranches: true },
    { read: true, pushCogBranches: true, extra: true },
    { read: true, pushCogBranches: true, extra: undefined },
    { read: false, pushCogBranches: true },
    { read: "true", pushCogBranches: true },
    { read: 1, pushCogBranches: true },
    { read: null, pushCogBranches: true },
    { read: undefined, pushCogBranches: true },
    { read: true, pushCogBranches: "true" },
    { read: true, pushCogBranches: 1 },
    { read: true, pushCogBranches: 0 },
    { read: true, pushCogBranches: null },
    { read: true, pushCogBranches: undefined },
    { read: true, push: true },
    { read: true, pushCogBranches: [true] },
  ];
  for (const input of rejected) {
    assert.equal(parseGrant(input), null);
  }
});

test("inherited and special keys do not make a grant", () => {
  const inherited = { read: true, pushCogBranches: true };
  assert.equal(parseGrant(Object.create(inherited)), null);
  assert.equal(
    parseGrant(Object.assign(Object.create(inherited), { read: true })),
    null,
  );
  assert.equal(
    parseGrant(Object.assign(Object.create(inherited), { a: 1, b: 2 })),
    null,
  );
  assert.equal(
    parseGrant(
      Object.assign(Object.create({ pushCogBranches: true }), {
        read: true,
        extra: 1,
      }),
    ),
    null,
  );
  assert.equal(
    parseGrant(
      JSON.parse('{"read":true,"pushCogBranches":true,"__proto__":{}}'),
    ),
    null,
  );
  assert.equal(
    parseGrant(
      JSON.parse('{"read":true,"__proto__":{"pushCogBranches":true}}'),
    ),
    null,
  );
});

test("one key that joins both field names does not make a grant", () => {
  const joined = "pushCogBranches,read";
  const inherited = { read: true, pushCogBranches: true };
  assert.equal(parseGrant({ [joined]: true }), null);
  assert.equal(
    parseGrant(Object.assign(Object.create(inherited), { [joined]: true })),
    null,
  );
  assert.equal(
    parseGrant(
      Object.defineProperties(
        { [joined]: true },
        { read: { value: true }, pushCogBranches: { value: true } },
      ),
    ),
    null,
  );
});

test("each field of a grant is read once", () => {
  const reads: string[] = [];
  const input = {
    get read() {
      reads.push("read");
      return true;
    },
    get pushCogBranches() {
      reads.push("pushCogBranches");
      return false;
    },
  };
  assert.deepEqual(parseGrant(input), { read: true, pushCogBranches: false });
  assert.deepEqual(reads, ["read", "pushCogBranches"]);
});

test("repositories are a plain mapping of valid grants", () => {
  const grant = { read: true, pushCogBranches: false };
  assert.deepEqual(parseGrants({}), {});
  assert.deepEqual(parseGrants(Object.create(null)), {});
  assert.deepEqual(parseGrants({ "Shields/Dotfiles": grant }), {
    "shields/dotfiles": grant,
  });
  const reordered = { pushCogBranches: false, read: true };
  const parsed = parseGrants({ "shields/dotfiles": reordered });
  assert.notEqual(parsed["shields/dotfiles"], reordered);
  assert.equal(
    JSON.stringify(parsed),
    '{"shields/dotfiles":{"read":true,"pushCogBranches":false}}',
  );
  assert.deepEqual(
    parseGrants(
      JSON.parse('{"shields/dotfiles":{"read":true,"pushCogBranches":false}}'),
    ),
    { "shields/dotfiles": grant },
  );
  assert.throws(
    () =>
      parseGrants(
        JSON.parse('{"__proto__":{"read":true,"pushCogBranches":false}}'),
      ),
    { name: "PolicyError", message: "repository must be OWNER/REPO" },
  );
  for (const input of [
    undefined,
    null,
    5,
    "",
    [],
    new Set(["shields/dotfiles"]),
    new Map([["shields/dotfiles", grant]]),
    new Date(0),
    new Uint8Array(),
    Object.create({ "shields/dotfiles": grant }),
  ]) {
    assert.throws(() => parseGrants(input), {
      name: "PolicyError",
      message: "repositories must be a mapping",
    });
  }
});

test("a trailing dot still names a GitHub host", () => {
  for (const host of [
    "github.com",
    "api.github.com",
    "github.com.",
    "API.GITHUB.COM.",
    "api.github.com..",
  ]) {
    assert.equal(namesGitHubHost(host), true, host);
  }
  for (const host of [
    "uploads.github.com",
    "evilgithub.com",
    "github.com.evil.example",
    "xgithub.com",
    "github.com.example.",
    "api.api.github.com",
    "githubxcom",
    "apixgithub.com",
    "",
  ]) {
    assert.equal(namesGitHubHost(host), false, host);
  }
});

test("every host that classify accepts is one the Worker sends to the policy", () => {
  for (const host of [
    "github.com",
    "api.github.com",
    "GitHub.com",
    "API.GITHUB.COM",
    "github.com.",
    "uploads.github.com",
    "gist.github.com",
    "www.github.com",
    "raw.githubusercontent.com",
    "github.com:443",
  ]) {
    let accepted = true;
    try {
      classify({ host, method: "GET", target: "/" }, id);
    } catch (error) {
      assert.ok(error instanceof PolicyError, host);
      accepted = error.message !== "unsupported GitHub host";
    }
    assert.ok(!accepted || namesGitHubHost(host), host);
  }
});

test("a body is inspected exactly when classify reads it", () => {
  const receivePackPath = "/shields/dotfiles.git/git-receive-pack";
  const cases: [string, string, string, InspectedBody | null][] = [
    ["github.com", "POST", receivePackPath, "push"],
    ["GitHub.com", "post", receivePackPath, "push"],
    ["github.com", "POST", `${receivePackPath}?`, "push"],
    ["github.com", "POST", `${receivePackPath}#x`, "push"],
    ["github.com", "POST", `${receivePackPath}?x=1`, null],
    ["github.com", "POST", `//github.com${receivePackPath}`, null],
    ["github.com", "POST", `/\\github.com${receivePackPath}`, null],
    ["github.com", "POST", "/shields/..git/git-receive-pack", null],
    ["github.com", "POST", "/shields/dotfiles.git\\git-receive-pack", "push"],
    [
      "github.com",
      "POST",
      "/x/../shields/dotfiles.git/git-receive-pack",
      "push",
    ],
    ["github.com", "GET", receivePackPath, null],
    ["github.com", "POST", "/shields/dotfiles.git/git-upload-pack", null],
    ["github.com", "POST", `${receivePackPath}/.`, null],
    ["github.com", "POST", "//shields/dotfiles.git/git-receive-pack", null],
    ["github.com", "POST", "/git-receive-pack", null],
    [
      "github.com",
      "POST",
      "//evil.example/shields/dotfiles.git/git-receive-pack",
      null,
    ],
    [
      "github.com",
      "POST",
      "/\\evil.example/shields/dotfiles.git/git-receive-pack",
      null,
    ],
    ["api.github.com", "POST", "//evil.example/graphql", null],
    ["api.github.com", "POST", "/\\evil.example/graphql", null],
    ["github.com", "POST", "/graphql", null],
    ["api.github.com", "POST", "/graphql", "graphql"],
    ["api.github.com", "POST", "/graphql?", "graphql"],
    ["api.github.com", "POST", "/graphql#x", "graphql"],
    ["api.github.com", "POST", "/graphql?x=1", null],
    ["api.github.com", "POST", "//api.github.com/graphql", null],
    ["api.github.com", "POST", "/x/../graphql", "graphql"],
    ["api.github.com", "POST", "/./graphql", "graphql"],
    ["api.github.com", "POST", "/%2e/graphql", "graphql"],
    ["api.github.com", "GET", "/graphql", null],
    ["api.github.com", "POST", "/graphql/", null],
    ["api.github.com", "POST", "/graphql/.", null],
    ["api.github.com", "POST", "/GraphQL", null],
    ["api.github.com", "POST", "/x/graphql", null],
    ["api.github.com", "POST", "/api/graphql", null],
    ["api.github.com", "POST", "/graphql.json", null],
    ["api.github.com", "POST", "/graphqlx", null],
    ["api.github.com", "POST", "/repos/shields/dotfiles/pulls", "pull"],
    ["api.github.com", "POST", "/repos/shields/dotfiles/pulls?", "pull"],
    ["api.github.com", "POST", "/repos/shields/dotfiles/pulls#x", "pull"],
    ["api.github.com", "POST", "/repos/shields/dotfiles/x/../pulls", "pull"],
    ["api.github.com", "POST", "/repos/shields/dotfiles/pulls?draft=1", null],
    ["api.github.com", "POST", "/repos/shields/dotfiles/pulls/", null],
    ["api.github.com", "POST", "/repos/shields/dotfiles/pulls/1", null],
    ["api.github.com", "POST", "/repos/shields/dotfiles/pulls/1/merge", null],
    ["api.github.com", "POST", "/repos/shields/dotfiles/Pulls", null],
    ["api.github.com", "POST", "/repos/shields/dotfiles/%70ulls", null],
    ["api.github.com", "POST", "/repos/shields/dotfiles/issues", null],
    ["api.github.com", "POST", "/repos/shields/pulls", null],
    ["api.github.com", "POST", "/repositories/1/pulls", null],
    ["api.github.com", "PUT", "/repos/shields/dotfiles/pulls", null],
    ["api.github.com", "PATCH", "/repos/shields/dotfiles/pulls", null],
    ["api.github.com", "GET", "/repos/shields/dotfiles/pulls", null],
    ["github.com", "POST", "/repos/shields/dotfiles/pulls", null],
    ["api.github.com", "POST", receivePackPath, null],
    ["github.com.", "POST", receivePackPath, null],
    ["uploads.github.com", "POST", "/graphql", null],
    ["github.com", "POST", "http://[", null],
  ];
  for (const [host, method, target, expected] of cases) {
    assert.equal(inspectedBody(host, method, target), expected, target);
    let read = false;
    try {
      classify(
        {
          host,
          method,
          target,
          get body() {
            read = true;
            return new Uint8Array();
          },
        },
        id,
      );
    } catch (error) {
      assert.ok(error instanceof PolicyError, target);
    }
    assert.equal(read, expected !== null, target);
  }
});

test("a push without an inspected body is denied", () => {
  assert.throws(
    () =>
      classify(
        {
          host: "github.com",
          method: "POST",
          target: "/shields/dotfiles.git/git-receive-pack",
        },
        id,
      ),
    {
      name: "PolicyError",
      message: "Git push commands were not inspected",
    },
  );
});

test("a pull request without an inspected body is denied", () => {
  assert.throws(
    () =>
      classify(
        {
          host: "api.github.com",
          method: "POST",
          target: "/repos/shields/dotfiles/pulls",
        },
        id,
      ),
    { name: "PolicyError", message: "unsupported GitHub API operation" },
  );
});

const pullBody = (fields: unknown): Buffer =>
  Buffer.from(JSON.stringify(fields));
const openPull = (body: Uint8Array): Classification =>
  classify(
    {
      host: "api.github.com",
      method: "POST",
      target: "/repos/Shields/Dotfiles/pulls",
      body,
    },
    id,
  );

test("a pull request from the VM's own branch is classified with its head, and needs the push grant", () => {
  const head = `cog/${id}/fix`;
  assert.deepEqual(
    openPull(
      pullBody({ title: "Fix", head, base: "main", body: "", draft: true }),
    ),
    {
      repository: "shields/dotfiles",
      operation: "pull.create",
      refs: [`refs/heads/${head}`],
    },
  );
  assert.equal(
    authorize({ read: true, pushCogBranches: true }, "pull.create"),
    "authenticated",
  );
  assert.throws(
    () => authorize({ read: true, pushCogBranches: false }, "pull.create"),
    {
      name: "PolicyError",
      message: "pull requests are not granted for this repository",
    },
  );
});

test("the pull request sent upstream holds only what was checked, one member of each name", () => {
  const head = `cog/${id}/fix`;
  const decoded = (text: string): unknown =>
    JSON.parse(
      Buffer.from(pullRequest(Buffer.from(text), id).body).toString(),
    ) as unknown;
  assert.deepEqual(
    decoded(
      `{"head":"cog/${id}/other","title":"Fix","base":"main","head":"${head}"}`,
    ),
    { title: "Fix", head, base: "main" },
  );
  const rebuilt = Buffer.from(
    pullRequest(
      pullBody({ draft: false, body: "B", base: "b", head, title: "T" }),
      id,
    ).body,
  ).toString();
  assert.equal(
    rebuilt,
    JSON.stringify({ title: "T", head, base: "b", body: "B", draft: false }),
  );
  assert.throws(
    () =>
      pullRequest(
        Buffer.from(
          `{"title":"T","base":"main","head":"${head}","head":"main"}`,
        ),
        id,
      ),
    /outside this VM's cog namespace/,
  );
});

test("a pull request with another head, another field or another shape is denied", () => {
  const head = `cog/${id}/fix`;
  const good = { title: "T", head, base: "main" };
  for (const other of [
    "main",
    "cog/fix",
    `cog/${id}`,
    `cog/${id.replace("0", "1")}/fix`,
    `Cog/${id}/fix`,
    `shields:${head}`,
    `refs/heads/${head}`,
    `heads/${head}`,
    ` ${head}`,
  ]) {
    assert.throws(
      () => openPull(pullBody({ ...good, head: other })),
      {
        name: "PolicyError",
        message: `pull request head is outside this VM's cog namespace; allowed namespace: cog/${id}/*`,
      },
      other,
    );
  }
  for (const other of [
    `cog/${id}/`,
    `cog/${id}/../../main`,
    `cog/${id}/fix:main`,
    `cog/${id}/a b`,
    `cog/${id}/fix\n`,
    `cog/${id}/fix\u{D800}`,
  ]) {
    assert.throws(
      () => openPull(pullBody({ ...good, head: other })),
      {
        name: "PolicyError",
        message: "pull request head is not a valid Git ref name",
      },
      other,
    );
  }
  for (const base of ["main", "release/1.0", "feature/cog/x", "cogs/x"]) {
    assert.equal(
      openPull(pullBody({ ...good, base })).operation,
      "pull.create",
    );
  }
  for (const base of [
    `cog/${id}/base`,
    "cog/11111111-89ab-4cde-8fab-0123456789ab/base",
    "cog/x",
    `refs/heads/cog/${id}/base`,
    `heads/cog/${id}/base`,
    `\u{DC00}cog/${id}/base`,
    "refs/heads/main",
    "heads/main",
    "",
    " main",
    "main ",
    "main\n",
    "shields:main",
    "a..b",
    "main.lock",
  ]) {
    assert.throws(
      () => openPull(pullBody({ ...good, base })),
      {
        name: "PolicyError",
        message: "pull request base must be a branch outside the cog namespace",
      },
      base,
    );
  }
  for (const extra of [
    { head_repo: "shields/dotfiles" },
    { issue: 1 },
    { maintainer_can_modify: true },
    { Head: "main" },
    { labels: ["automerge"] },
  ]) {
    assert.throws(
      () => openPull(pullBody({ ...good, ...extra })),
      /may set only title, head, base, body and draft/,
      JSON.stringify(extra),
    );
  }
  assert.throws(
    () =>
      openPull(
        Buffer.from(
          `{"title":"T","head":"${head}","base":"main","__proto__":{"issue":1}}`,
        ),
      ),
    /may set only/,
  );
  for (const wrong of [
    { title: 1 },
    { title: undefined },
    { head: [head] },
    { base: null },
    { base: undefined },
    { body: null },
    { body: 1 },
    { draft: "true" },
    { draft: null },
  ]) {
    assert.throws(
      () => openPull(pullBody({ ...good, ...wrong })),
      /needs title, head and base as strings/,
      JSON.stringify(wrong),
    );
  }
  for (const [text, message] of [
    ["", /invalid pull request JSON/],
    [`${JSON.stringify(good)}x`, /invalid pull request JSON/],
    ["null", /invalid pull request$/],
    [`[${JSON.stringify(good)}]`, /invalid pull request$/],
    ['"text"', /invalid pull request$/],
  ] as const) {
    assert.throws(() => openPull(Buffer.from(text)), message, text);
  }
});
