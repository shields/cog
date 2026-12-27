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

import {
  Kind,
  getOperationAST,
  parse,
  type ArgumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type SelectionNode,
  type ValueNode,
} from "graphql";

export interface Grant {
  read: boolean;
  pushCogBranches: boolean;
}
export const grantProfiles = {
  read: { read: true, pushCogBranches: false },
  cog: { read: true, pushCogBranches: true },
} as const satisfies Record<string, Grant>;
export type Profile = keyof typeof grantProfiles;
export type Access = "anonymous" | "authenticated";
export type Operation =
  | "git.read"
  | "git.push"
  | "api.read"
  | "identity.read"
  | "graphql.read"
  | "pull.create"
  | "public.read"
  | "model.claude"
  | "model.fireworks"
  | "model.codex";

export interface RequestInfo {
  host: string;
  method: string;
  target: string;
  body?: Uint8Array;
}

export interface Classification {
  repository: string | null;
  operation: Operation;
  refs: string[];
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export class PushDenied extends PolicyError {
  readonly report: Uint8Array<ArrayBuffer> | null;

  constructor(message: string, report: Uint8Array<ArrayBuffer> | null) {
    super(message);
    this.name = "PushDenied";
    this.report = report;
  }
}

const repositoryName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const hexSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const shallowLine = /^shallow (?:[0-9a-f]{40}|[0-9a-f]{64})\n?$/;
// After a second slash or a backslash the URL parser reads an authority, whose
// credentials Node would send upstream as an Authorization header and whose
// path GitHub resolves differently from the one that was classified. The
// parser also drops tabs and line breaks, so "/\t/" reads as "//".
const originForm = /^\/(?![/\\\t\n\r])/;
const gitRoute =
  /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;
const gitEndpoint = /\/(?:info\/refs|git-upload-pack|git-receive-pack)$/;
const webHost = /^github\.com\.*$/i;
const githubHost = /^(?:api\.)?github\.com\.*$/i;
const webRoute = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/|$)/;
const restRoute = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/|$)/;
const pullsRoute = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pulls$/;
const repositoryIdLink =
  /<https:\/\/api\.github\.com\/repositories\/\d+(?=[/?>])/g;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function denial(
  host: string,
  target: string,
  message: string,
  requestId: string | null,
): { contentType: string; body: string } {
  if (webHost.test(host) && gitEndpoint.test(target.split("?", 1)[0] ?? "")) {
    return {
      contentType: "text/plain; charset=utf-8",
      body:
        requestId === null
          ? `${message}\n`
          : `${message}\nrequest ID: ${requestId}\n`,
    };
  }
  return {
    contentType: "application/json",
    body: JSON.stringify(
      requestId === null ? { message } : { message, request_id: requestId },
    ),
  };
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(
    parts.reduce((length, part) => length + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

function pktLine(data: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat([
    encoder.encode((data.length + 4).toString(16).padStart(4, "0")),
    data,
  ]);
}

function pushReport(
  capabilities: string[],
  statuses: string[],
): Uint8Array<ArrayBuffer> | null {
  if (
    !capabilities.includes("report-status") &&
    !capabilities.includes("report-status-v2")
  ) {
    return null;
  }
  const flush = encoder.encode("0000");
  const report = concat([
    ...["unpack ok", ...statuses].map((line) =>
      pktLine(encoder.encode(`${line}\n`)),
    ),
    flush,
  ]);
  if (!capabilities.includes("side-band-64k")) {
    return report;
  }
  const packets: Uint8Array[] = [];
  for (let offset = 0; offset < report.length; offset += 65_515) {
    packets.push(
      pktLine(
        concat([Uint8Array.of(1), report.subarray(offset, offset + 65_515)]),
      ),
    );
  }
  return concat([...packets, flush]);
}

export function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function isRepository(repository: string): boolean {
  return (
    repositoryName.test(repository) &&
    repository.split("/").every((part) => part !== "." && part !== "..")
  );
}

export function normalizeRepository(repository: string): string {
  if (!isRepository(repository)) {
    throw new PolicyError("repository must be OWNER/REPO");
  }
  return repository.toLowerCase();
}

export function parseGrant(input: unknown): Grant | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const keys = Object.keys(input);
  if (
    keys.length !== 2 ||
    !keys.includes("read") ||
    !keys.includes("pushCogBranches")
  ) {
    return null;
  }
  const { read, pushCogBranches } = input as Record<string, unknown>;
  return read === true && typeof pushCogBranches === "boolean"
    ? { read, pushCogBranches }
    : null;
}

// YAML's !!set, !!omap and !!timestamp tags give a Set, a Map and a Date, which
// have no own entries and would read as an empty mapping.
function isMapping(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function parseGrants(input: unknown): Record<string, Grant> {
  if (!isMapping(input)) {
    throw new PolicyError("repositories must be a mapping");
  }
  const grants: Record<string, Grant> = {};
  for (const [repository, rawGrant] of Object.entries(input)) {
    const grant = parseGrant(rawGrant);
    if (!grant) {
      throw new PolicyError(`invalid grant for ${repository}`);
    }
    const key = normalizeRepository(repository);
    if (Object.hasOwn(grants, key)) {
      throw new PolicyError(`duplicate repository ${repository}`);
    }
    grants[key] = grant;
  }
  return grants;
}

export function cogPrefix(instanceId: string): string {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(instanceId)) {
    throw new PolicyError("invalid VM identity");
  }
  return `refs/heads/cog/${instanceId}/`;
}

// Before a push larger than http.postBuffer, git checks its credentials by
// posting a body that is only a flush packet.
function isPushProbe(body: Uint8Array): boolean {
  return body.length === 4 && decoder.decode(body) === "0000";
}

export function requireIdentityEncoding(
  contentEncoding: string | null | undefined,
): void {
  // GitHub acts on the decoded body, not the bytes the gateway inspects.
  if (
    contentEncoding !== undefined &&
    contentEncoding !== null &&
    contentEncoding.toLowerCase() !== "identity"
  ) {
    throw new PolicyError("encoded request bodies are unsupported");
  }
}

// The names that git check-ref-format rejects for a ref that begins with refs/.
// The cog-namespace test is a prefix test, which admits
// refs/heads/cog/ID/../../main. A lone surrogate, which a JSON string can hold,
// has no UTF-8 form, and parsers differ on the character they read for it.
export function isValidRefName(ref: string): boolean {
  return (
    ref.isWellFormed() &&
    !/[\0-\u{20}\u{7F}~^:?*[\\]|\.\.|@\{|\/\/|\/$|\.$|\/\.|\.lock(?:\/|$)/u.test(
      ref,
    )
  );
}

// Each parse() call must be given the whole body so far, which may only have
// grown since the previous call.
export class PushParser {
  readonly #instanceId: string;
  readonly #denials = new Map<string, string | null>();
  #capabilities: string[] = [];
  #offset = 0;

  constructor(instanceId: string) {
    this.#instanceId = instanceId;
  }

  parse(body: Uint8Array): { refs: string[]; bytes: number } | null {
    const instanceId = this.#instanceId;
    const denials = this.#denials;
    while (this.#offset + 4 <= body.length) {
      const offset = this.#offset;
      const sizeText = decoder.decode(body.subarray(offset, offset + 4));
      if (!/^[0-9a-fA-F]{4}$/.test(sizeText)) {
        throw new PolicyError("invalid Git push packet");
      }
      const size = Number.parseInt(sizeText, 16);
      if (size === 0) {
        if (isPushProbe(body)) {
          return null;
        }
        if (denials.size === 0) {
          throw new PolicyError("Git push has no ref updates");
        }
        const denied = denials.values().find((reason) => reason !== null);
        if (denied) {
          throw new PushDenied(
            denied,
            pushReport(
              this.#capabilities,
              Array.from(
                denials,
                ([ref, reason]) =>
                  `ng ${ref} ${reason ?? "another ref update in this push is denied"}`,
              ),
            ),
          );
        }
        return { refs: [...denials.keys()], bytes: offset + 4 };
      }
      if (size < 5 || size > 65_520) {
        throw new PolicyError("invalid Git push packet length");
      }
      if (offset + size > body.length) {
        return null;
      }
      const line = decoder.decode(body.subarray(offset + 4, offset + size));
      const first = denials.size === 0;
      // A push from a shallow clone lists its shallow commits before the first
      // command.
      if (first && shallowLine.test(line)) {
        this.#offset += size;
        continue;
      }
      const [command = "", lineCapabilities, ...rest] = line.split("\0");
      if (rest.length > 0) {
        throw new PolicyError("unexpected Git push capabilities");
      }
      if (first) {
        this.#capabilities = lineCapabilities?.split(/\s+/) ?? [];
        if (
          this.#capabilities.some((capability) =>
            /^push-options(?:=|$)/.test(capability),
          )
        ) {
          throw new PolicyError("Git push options are unsupported");
        }
      } else if (lineCapabilities !== undefined) {
        throw new PolicyError("unexpected Git push capabilities");
      }
      const match = /^([0-9a-f]+) ([0-9a-f]+) (refs\/[^\s\0]+)\n?$/.exec(
        command,
      );
      if (
        !match ||
        !hexSha.test(match[1] ?? "") ||
        !hexSha.test(match[2] ?? "") ||
        match[1]?.length !== match[2]?.length
      ) {
        throw new PolicyError("unsupported Git push command");
      }
      const ref = match[3] ?? "";
      if (denials.has(ref)) {
        throw new PolicyError("duplicate Git push destination");
      }
      if (!isValidRefName(ref)) {
        throw new PolicyError("push destination is not a valid Git ref name");
      }
      denials.set(
        ref,
        ref.startsWith(cogPrefix(instanceId))
          ? /^0+$/.test(match[2] ?? "")
            ? "branch deletion is denied"
            : null
          : `push destination is outside this VM's cog namespace; allowed namespace: cog/${instanceId}/*`,
      );
      this.#offset += size;
    }
    return null;
  }
}

export function parsePushCommands(
  body: Uint8Array,
  instanceId: string,
): { refs: string[]; bytes: number } | null {
  return new PushParser(instanceId).parse(body);
}

function value(
  node: ValueNode | undefined,
  variables: Record<string, unknown>,
): string {
  if (node?.kind === Kind.STRING) {
    return node.value;
  }
  if (node?.kind === Kind.VARIABLE) {
    const variable = variables[node.name.value];
    if (typeof variable === "string") {
      return variable;
    }
  }
  throw new PolicyError("GraphQL repository owner and name must be strings");
}

function argument(field: FieldNode, name: string): ArgumentNode | undefined {
  return field.arguments?.find((item) => item.name.value === name);
}

// Re-expanding a fragment adds no new fields, and doing so for every spread
// costs time and memory exponential in the nesting depth.
function rootFields(
  selections: readonly SelectionNode[],
  fragments: Map<string, FragmentDefinitionNode>,
  expanded = new Set<string>(),
): FieldNode[] {
  const fields: FieldNode[] = [];
  const visiting = new Set<string>();
  const collect = (items: readonly SelectionNode[]): void => {
    for (const selection of items) {
      if (selection.kind === Kind.FIELD) {
        fields.push(selection);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        collect(selection.selectionSet.selections);
      } else {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (!fragment || visiting.has(name)) {
          throw new PolicyError("unknown or recursive GraphQL fragment");
        }
        if (!expanded.has(name)) {
          expanded.add(name);
          visiting.add(name);
          collect(fragment.selectionSet.selections);
          visiting.delete(name);
        }
      }
    }
  };
  collect(selections);
  return fields;
}

export function graphqlRepository(body: Uint8Array): string {
  if (body.length > 1_048_576) {
    throw new PolicyError("GraphQL request is too large");
  }
  let input: unknown;
  try {
    input = JSON.parse(decoder.decode(body)) as unknown;
  } catch {
    throw new PolicyError("invalid GraphQL JSON");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PolicyError("invalid GraphQL request");
  }
  const payload = input as Record<string, unknown>;
  if (typeof payload.query !== "string") {
    throw new PolicyError("GraphQL query is missing");
  }
  if (
    payload.variables !== undefined &&
    payload.variables !== null &&
    (typeof payload.variables !== "object" || Array.isArray(payload.variables))
  ) {
    throw new PolicyError("invalid GraphQL variables");
  }
  let document;
  try {
    document = parse(payload.query, { maxTokens: 10_000 });
  } catch {
    throw new PolicyError("invalid GraphQL document");
  }
  const operation = getOperationAST(
    document,
    typeof payload.operationName === "string"
      ? payload.operationName
      : undefined,
  );
  if (operation?.operation !== "query") {
    throw new PolicyError("only GraphQL queries are allowed");
  }
  const fragments = new Map(
    document.definitions
      .filter((definition) => definition.kind === Kind.FRAGMENT_DEFINITION)
      .map((definition) => [definition.name.value, definition]),
  );
  const variables = (payload.variables ?? {}) as Record<string, unknown>;
  const repositories = new Set<string>();
  // Every viewer selection is held to the same rule, so they share one set; the
  // root fields follow a different rule and keep their own.
  const viewerFragments = new Set<string>();
  for (const field of rootFields(
    operation.selectionSet.selections,
    fragments,
  )) {
    if (field.name.value === "__typename" || field.name.value === "rateLimit") {
      continue;
    }
    if (field.name.value === "viewer") {
      if (
        !field.selectionSet ||
        rootFields(
          field.selectionSet.selections,
          fragments,
          viewerFragments,
        ).some(
          (selection) =>
            selection.name.value !== "login" || selection.selectionSet,
        )
      ) {
        throw new PolicyError("unsupported GraphQL viewer field");
      }
      continue;
    }
    if (field.name.value !== "repository") {
      throw new PolicyError("unsupported GraphQL root field");
    }
    repositories.add(
      normalizeRepository(
        `${value(argument(field, "owner")?.value, variables)}/${value(argument(field, "name")?.value, variables)}`,
      ),
    );
  }
  if (repositories.size !== 1) {
    throw new PolicyError("GraphQL query must name exactly one repository");
  }
  return [...repositories][0] ?? "";
}

const pullRequestFields = new Set(["title", "head", "base", "body", "draft"]);

// The body to send upstream is built here and is never the guest's bytes,
// which GitHub's parser could read differently from this one: which of two
// members of one name counts, for example.
export function pullRequest(
  body: Uint8Array,
  instanceId: string,
): { ref: string; body: Uint8Array<ArrayBuffer> } {
  let input: unknown;
  try {
    input = JSON.parse(decoder.decode(body)) as unknown;
  } catch {
    throw new PolicyError("invalid pull request JSON");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PolicyError("invalid pull request");
  }
  if (Object.keys(input).some((name) => !pullRequestFields.has(name))) {
    throw new PolicyError(
      "a pull request may set only title, head, base, body and draft",
    );
  }
  const {
    title,
    head,
    base,
    body: text,
    draft,
  } = input as Record<string, unknown>;
  if (
    typeof title !== "string" ||
    typeof head !== "string" ||
    typeof base !== "string" ||
    (text !== undefined && typeof text !== "string") ||
    (draft !== undefined && typeof draft !== "boolean")
  ) {
    throw new PolicyError(
      "a pull request needs title, head and base as strings, and takes body as a string and draft as a boolean",
    );
  }
  const ref = `refs/heads/${head}`;
  if (!ref.startsWith(cogPrefix(instanceId))) {
    throw new PolicyError(
      `pull request head is outside this VM's cog namespace; allowed namespace: cog/${instanceId}/*`,
    );
  }
  if (!isValidRefName(ref)) {
    throw new PolicyError("pull request head is not a valid Git ref name");
  }
  // A VM that could push to the base would get its pull request marked as
  // merged by pushing the head's commits there, and would write the files
  // that GitHub reads from the base, such as CODEOWNERS. Git reads heads/NAME
  // and refs/heads/NAME as the branch NAME too.
  if (
    /^(?:cog|heads|refs)\//.test(base) ||
    !isValidRefName(`refs/heads/${base}`)
  ) {
    throw new PolicyError(
      "pull request base must be a branch outside the cog namespace",
    );
  }
  return {
    ref,
    body: encoder.encode(
      JSON.stringify({ title, head, base, body: text, draft }),
    ),
  };
}

export function namesGitHubHost(hostname: string): boolean {
  return githubHost.test(hostname);
}

export function requireNoGetOrHeadBody(
  method: string,
  transferEncoding: string | null | undefined,
  contentLength: string | null | undefined,
): void {
  const verb = method.toUpperCase();
  // Content-Length is tested as text: Number() maps a value such as the "5, 5"
  // that Headers.get() returns for duplicate headers to NaN, which reads as no
  // body.
  if (
    (verb === "GET" || verb === "HEAD") &&
    ((transferEncoding !== undefined && transferEncoding !== null) ||
      !/^0*$/.test(contentLength ?? ""))
  ) {
    throw new PolicyError("GET and HEAD requests must not have a body");
  }
}

export type InspectedBody = "push" | "graphql" | "pull";

// The gateway and the Worker both ask this which body to buffer for a target,
// so each buffers a body exactly when classify() reads it.
export function inspectedBody(
  host: string,
  method: string,
  target: string,
): InspectedBody | null {
  const lowered = host.toLowerCase();
  if (
    method.toUpperCase() !== "POST" ||
    (lowered !== "github.com" && lowered !== "api.github.com")
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(target, `https://${lowered}`);
  } catch {
    return null;
  }
  if (url.host !== lowered || !originForm.test(target) || url.search) {
    return null;
  }
  if (lowered === "github.com") {
    const match = gitRoute.exec(url.pathname);
    return match?.[3] === "git-receive-pack" &&
      isRepository(`${match[1] ?? ""}/${match[2] ?? ""}`)
      ? "push"
      : null;
  }
  if (url.pathname === "/graphql") {
    return "graphql";
  }
  const pulls = pullsRoute.exec(url.pathname);
  return pulls && isRepository(`${pulls[1] ?? ""}/${pulls[2] ?? ""}`)
    ? "pull"
    : null;
}

export function classify(
  request: RequestInfo,
  instanceId: string,
): Classification {
  const host = request.host.toLowerCase();
  if (host !== "github.com" && host !== "api.github.com") {
    throw new PolicyError("unsupported GitHub host");
  }
  const method = request.method.toUpperCase();
  let url: URL;
  try {
    url = new URL(request.target, `https://${host}`);
  } catch {
    throw new PolicyError("invalid request target");
  }
  if (url.host !== host || !originForm.test(request.target)) {
    throw new PolicyError("request target must stay on its GitHub host");
  }
  if (host === "github.com") {
    const match = gitRoute.exec(url.pathname);
    if (match) {
      const repository = normalizeRepository(
        `${match[1] ?? ""}/${match[2] ?? ""}`,
      );
      const route = match[3];
      if (
        route === "info/refs" &&
        method === "GET" &&
        (url.search === "?service=git-upload-pack" ||
          url.search === "?service=git-receive-pack")
      ) {
        return {
          repository,
          operation:
            url.search === "?service=git-receive-pack"
              ? "git.push"
              : "git.read",
          refs: [],
        };
      }
      if (route === "git-upload-pack" && method === "POST" && !url.search) {
        return { repository, operation: "git.read", refs: [] };
      }
      if (route === "git-receive-pack" && method === "POST" && !url.search) {
        if (!request.body) {
          throw new PolicyError("Git push commands were not inspected");
        }
        if (isPushProbe(request.body)) {
          return { repository, operation: "git.push", refs: [] };
        }
        const parsed = parsePushCommands(request.body, instanceId);
        if (parsed === null) {
          throw new PolicyError("incomplete Git push commands");
        }
        return { repository, operation: "git.push", refs: parsed.refs };
      }
      throw new PolicyError("unsupported GitHub Git operation");
    }
    const web = webRoute.exec(url.pathname);
    if (web && (method === "GET" || method === "HEAD")) {
      return {
        repository: normalizeRepository(`${web[1] ?? ""}/${web[2] ?? ""}`),
        operation: "public.read",
        refs: [],
      };
    }
    throw new PolicyError("unsupported GitHub web operation");
  }
  if (url.pathname === "/__cog__/health" && method === "GET" && !url.search) {
    return { repository: null, operation: "public.read", refs: [] };
  }
  if (
    url.pathname === "/graphql" &&
    method === "POST" &&
    !url.search &&
    request.body
  ) {
    return {
      repository: graphqlRepository(request.body),
      operation: "graphql.read",
      refs: [],
    };
  }
  if (url.pathname === "/user" && method === "GET" && !url.search) {
    return { repository: null, operation: "identity.read", refs: [] };
  }
  const pulls = pullsRoute.exec(url.pathname);
  if (pulls && method === "POST" && !url.search && request.body) {
    return {
      repository: normalizeRepository(`${pulls[1] ?? ""}/${pulls[2] ?? ""}`),
      operation: "pull.create",
      refs: [pullRequest(request.body, instanceId).ref],
    };
  }
  const match = restRoute.exec(url.pathname);
  if (match && (method === "GET" || method === "HEAD")) {
    return {
      repository: normalizeRepository(`${match[1] ?? ""}/${match[2] ?? ""}`),
      operation: "api.read",
      refs: [],
    };
  }
  throw new PolicyError("unsupported GitHub API operation");
}

// GitHub's pagination links address the repository by ID, which classify
// rejects. Location stays as is: GitHub redirects a renamed repository's old
// name to its ID, so rewriting a redirect back to the requested name loops.
export function rewriteLinks(
  link: string,
  classification: Classification,
): string {
  return classification.operation !== "api.read" ||
    classification.repository === null
    ? link
    : link.replaceAll(
        repositoryIdLink,
        `<https://api.github.com/repos/${classification.repository}`,
      );
}

// The health path is the only public read with no repository.
export function isHealthCheck(classification: Classification): boolean {
  return (
    classification.operation === "public.read" &&
    classification.repository === null
  );
}

const blockedResponseHeaders = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "set-cookie",
]);

export function isBlockedResponseHeader(name: string): boolean {
  return blockedResponseHeaders.has(name);
}

export function authorize(grant: Grant | null, operation: Operation): Access {
  if (operation === "public.read") {
    return "anonymous";
  }
  if (!grant?.read) {
    if (operation === "git.read" || operation === "api.read") {
      return "anonymous";
    }
    throw new PolicyError("repository is not granted to this VM");
  }
  if (operation === "git.push" && !grant.pushCogBranches) {
    throw new PolicyError(
      "cog-branch pushes are not granted for this repository",
    );
  }
  if (operation === "pull.create" && !grant.pushCogBranches) {
    throw new PolicyError("pull requests are not granted for this repository");
  }
  return "authenticated";
}
