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

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { PolicyError, type Classification } from "../gateway/policy.ts";
import { Secret } from "../gateway/secret.ts";
import {
  CloudAuthority,
  type AllowResult,
  type CloudAccessLog,
  type CloudInstance,
  type CloudPolicyEvent,
} from "./authority.ts";
import {
  handleOutbound,
  isModelRequest,
  type OutboundAuthority,
} from "./outbound.ts";

interface Env {
  AUTHORITY: DurableObjectNamespace<AuthorityDO>;
  AGENTS: DurableObjectNamespace<AgentContainer>;
  SESSIONS: R2Bucket;
  GITHUB_CLIENT_ID: string;
  ADMIN_TOKEN: string;
}

function authority(env: Env): DurableObjectStub<AuthorityDO> {
  return env.AUTHORITY.get(env.AUTHORITY.idFromName("global"));
}

type WireAllowResult =
  | Exclude<AllowResult, { allowed: true }>
  | (Omit<Extract<AllowResult, { allowed: true }>, "token"> & {
      token: string | null;
    });

export class AuthorityDO extends DurableObject<Env> {
  private readonly state = new CloudAuthority(
    this.ctx.storage,
    this.env.GITHUB_CLIENT_ID,
  );

  async register(name: string): Promise<CloudInstance> {
    const instance = await this.state.register(name, "admin");
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
    }
    return instance;
  }

  instance(id: string): Promise<CloudInstance | null> {
    return this.state.instance(id);
  }

  instances(): Promise<CloudInstance[]> {
    return this.state.instances();
  }

  update(
    id: string,
    revision: number,
    grants: unknown,
  ): Promise<CloudInstance> {
    return this.state.update(id, revision, grants, "admin");
  }

  disable(id: string): Promise<void> {
    return this.state.disable(id, "admin");
  }

  installAuthorization(record: unknown): Promise<void> {
    return this.state.installAuthorization(record);
  }

  async allow(
    id: string,
    classification: Classification,
  ): Promise<WireAllowResult> {
    const result = await this.state.allow(id, classification);
    return result.allowed
      ? { ...result, token: result.token?.reveal() ?? null }
      : result;
  }

  deny(
    id: string,
    classification: Classification | null,
    reason: string,
  ): Promise<string> {
    return this.state.deny(id, classification, reason);
  }

  finish(
    requestId: string,
    status: number | null,
    durationMs: number,
    outcome: "completed" | "gateway-error" | "denied",
  ): Promise<void> {
    return this.state.finish(requestId, status, durationMs, outcome);
  }

  logs(id: string, limit: number): Promise<CloudAccessLog[]> {
    return this.state.logs(id, limit);
  }

  policyEvents(id: string, limit: number): Promise<CloudPolicyEvent[]> {
    return this.state.events(id, limit);
  }

  async alarm(): Promise<void> {
    try {
      await this.state.prune();
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + 86_400_000);
    }
  }
}

// When each instance last told its container object that it was in use, so
// that a stream of model requests costs one call a minute.
const reported = new Map<string, number>();

export class Outbound extends WorkerEntrypoint<Env, { instanceId: string }> {
  fetch(request: Request): Promise<Response> {
    const { instanceId } = this.ctx.props;
    const now = Date.now();
    if (
      isModelRequest(request) &&
      now - (reported.get(instanceId) ?? 0) >= 60_000
    ) {
      reported.set(instanceId, now);
      this.ctx.waitUntil(this.reportUse(instanceId));
    }
    const stub = authority(this.env);
    const connector: OutboundAuthority = {
      async allow(id, classification) {
        const result = await stub.allow(id, classification);
        if (!result.allowed) {
          throw new PolicyError(result.reason);
        }
        return {
          requestId: result.requestId,
          token: result.token === null ? null : new Secret(result.token),
          access: result.access,
        };
      },
      deny(id, classification, reason) {
        return stub.deny(id, classification, reason);
      },
      finish(requestId, status, durationMs, outcome) {
        return stub.finish(requestId, status, durationMs, outcome);
      },
    };
    return handleOutbound(request, instanceId, connector);
  }

  private async reportUse(instanceId: string): Promise<void> {
    try {
      await this.env.AGENTS.get(this.env.AGENTS.idFromName(instanceId)).used();
    } catch (error) {
      reported.delete(instanceId);
      console.error("cannot record container use", instanceId, String(error));
    }
  }
}

// A container stops after an hour in which nobody typed in it, its load stayed
// low and no agent in it called a model. The platform's own inactivity timeout
// counts only the requests that this object handles, which SSH and outbound
// traffic are not, so it is kept at its six-hour maximum as a backstop and the
// alarm decides.
const idleLimit = 3_600_000;
const checkInterval = 300_000;
// The platform's longest inactivity timeout, which each alarm sets again.
const backstop = 21_600_000;
const lastUseKey = "lastUse";
// Anything in the container can look like use, so a runaway agent would keep
// it billing for good without a limit on its age that use does not extend.
const ageLimit = 72_000_000;
const startedKey = "started";

export class AgentContainer extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        await container.setInactivityTimeout(backstop);
        if ((await ctx.storage.getAlarm()) === null) {
          await ctx.storage.setAlarm(Date.now() + checkInterval);
        }
      });
    }
  }

  async used(): Promise<void> {
    if (this.ctx.container?.running) {
      await this.ctx.storage.put(lastUseKey, Date.now());
    }
  }

  async alarm(): Promise<void> {
    const container = this.ctx.container;
    if (!container?.running) {
      return;
    }
    const now = Date.now();
    await this.ctx.storage.setAlarm(now + checkInterval);
    await container.setInactivityTimeout(backstop);
    const started = await this.ctx.storage.get<number>(startedKey);
    if (started === undefined) {
      await this.ctx.storage.put(startedKey, now);
    } else if (now - started >= ageLimit) {
      console.log("stopping a container after 20 hours", this.ctx.id.name);
      await container.destroy("age limit");
      await this.forget();
      return;
    }
    const inUse = await this.inUse(container);
    if (inUse === true) {
      await this.ctx.storage.put(lastUseKey, now);
      return;
    }
    const lastUse = await this.ctx.storage.get<number>(lastUseKey);
    if (lastUse === undefined) {
      await this.ctx.storage.put(lastUseKey, now);
      return;
    }
    // A check that fails cannot show that nobody is typing, so the container
    // gets the backstop's six hours instead of being stopped while in use.
    if (now - lastUse < (inUse === null ? backstop : idleLimit)) {
      return;
    }
    console.log("stopping an idle container", this.ctx.id.name);
    await container.destroy("idle");
    await this.forget();
  }

  private async forget(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.delete(startedKey);
  }

  // Idle is a status of its own, since 1 is what a shell or a runtime gives
  // for any failure.
  private async inUse(container: Container): Promise<boolean | null> {
    try {
      const process = await container.exec(
        ["/usr/local/lib/cog/cloudflare/in-use.sh"],
        {
          signal: AbortSignal.timeout(30_000),
          stdout: "ignore",
          stderr: "pipe",
        },
      );
      const { exitCode, stderr } = await process.output();
      if (exitCode === 0 || exitCode === 10) {
        return exitCode === 0;
      }
      console.error(
        "the in-use check failed",
        this.ctx.id.name,
        exitCode,
        new TextDecoder().decode(stderr.slice(0, 1024)),
      );
    } catch (error) {
      console.error("the in-use check failed", this.ctx.id.name, String(error));
    }
    return null;
  }

  async start(): Promise<void> {
    const instanceId = this.ctx.id.name;
    if (!instanceId) {
      throw new Error("container identity is missing");
    }
    const instance = await authority(this.env).instance(instanceId);
    if (!instance || instance.disabled) {
      throw new PolicyError("VM access has been revoked");
    }
    const container = this.ctx.container;
    if (!container) {
      throw new Error("container binding is missing");
    }
    const exports = this.ctx.exports as unknown as {
      Outbound: (options: { props: { instanceId: string } }) => Fetcher;
    };
    const outbound = exports.Outbound({ props: { instanceId } });
    console.log("configuring HTTP outbound interception", instanceId);
    await container.interceptAllOutboundHttp(outbound);
    console.log("configuring HTTPS outbound interception", instanceId);
    await container.interceptOutboundHttps("*", outbound);
    console.log("outbound interception configured", instanceId);
    if (container.running) {
      await this.used();
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(Date.now() + checkInterval);
      }
      return;
    }
    const image = container.images.base;
    if (!image) {
      throw new Error("container image is missing");
    }
    // The largest size Cloudflare offers by default. CPU is billed only as it is
    // used, so the extra cores speed up builds at little cost; memory and disk
    // are billed while the container runs, which the idle limit bounds.
    container.start({
      image,
      instance: { vcpu: 4, memoryMib: 12_288, diskMb: 20_000 },
      enableInternet: false,
      labels: { vm_id: instanceId },
      entrypoint: ["/usr/local/lib/cog/cloudflare/entrypoint.sh", instanceId],
    });
    const now = Date.now();
    await this.ctx.storage.put({ [startedKey]: now, [lastUseKey]: now });
    await this.ctx.storage.setAlarm(now + checkInterval);
    await container.setInactivityTimeout(backstop);
  }

  async stop(): Promise<void> {
    if (this.ctx.container?.running) {
      await this.ctx.container.destroy("VM removed");
    }
    await this.forget();
  }

  running(): boolean {
    return this.ctx.container?.running ?? false;
  }
}

async function authorized(request: Request, secret: Secret): Promise<boolean> {
  if (!secret.reveal() || secret.reveal().length < 32) {
    return false;
  }
  const supplied = request.headers.get("authorization");
  if (!supplied?.startsWith("Bearer ")) {
    return false;
  }
  const encoder = new TextEncoder();
  const [expected, actual] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(secret.reveal())),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied.slice(7))),
  ]);
  const left = new Uint8Array(expected);
  const right = new Uint8Array(actual);
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

async function input(request: Request): Promise<Record<string, unknown>> {
  const body = await request.arrayBuffer();
  if (body.byteLength > 65_536) {
    throw new PolicyError("request body is too large");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    throw new PolicyError("invalid JSON request");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new PolicyError("request body must be a JSON object");
  }
  return payload as Record<string, unknown>;
}

const sessionKeyPattern =
  /^(?:lima|cloudflare)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/[A-Za-z0-9._@+=,-]+(?:\/[A-Za-z0-9._@+=,-]+)*\.age$/;
const sessionPrefixPattern = /^[A-Za-z0-9._@+=,/-]*$/;
const sessionObjectLimit = 104_857_600;

function decodedOnce(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    throw new PolicyError("invalid session object key");
  }
}

function dotSegment(segment: string): boolean {
  return segment === "." || segment === "..";
}

function sessionKey(encoded: string): string {
  const key = decodedOnce(encoded);
  if (
    key.length > 1024 ||
    !sessionKeyPattern.test(key) ||
    key.split("/").some(dotSegment)
  ) {
    throw new PolicyError("invalid session object key");
  }
  return key;
}

// cog/session-store.ts validObjectPrefix accepts the same prefixes.
function sessionPrefix(prefix: string): string {
  const segments = prefix.split("/");
  if (
    prefix.length > 1024 ||
    !sessionPrefixPattern.test(prefix) ||
    segments.some(dotSegment) ||
    segments.slice(0, -1).includes("")
  ) {
    throw new PolicyError("invalid session object prefix");
  }
  return prefix;
}

function sessionSize(request: Request): number {
  const header = request.headers.get("content-length");
  const size = header !== null && /^[0-9]{1,9}$/.test(header) ? +header : 0;
  if (size < 1 || size > sessionObjectLimit || request.body === null) {
    throw new PolicyError("session object size is missing or too large");
  }
  return size;
}

async function sessions(
  request: Request,
  url: URL,
  env: Env,
): Promise<Response> {
  const objects = "/sessions/objects";
  if (url.pathname === objects) {
    if (request.method !== "GET") {
      return new Response(null, { status: 405 });
    }
    for (const name of new Set(url.searchParams.keys())) {
      if (
        (name !== "prefix" && name !== "cursor") ||
        url.searchParams.getAll(name).length > 1
      ) {
        return new Response(null, { status: 404 });
      }
    }
    const prefix = url.searchParams.get("prefix");
    const cursor = url.searchParams.get("cursor");
    if (prefix) {
      sessionPrefix(prefix);
    }
    if (cursor && cursor.length > 4096) {
      throw new PolicyError("invalid session object cursor");
    }
    const page = await env.SESSIONS.list({
      ...(prefix ? { prefix } : {}),
      ...(cursor ? { cursor } : {}),
      limit: 1000,
    });
    return Response.json({
      objects: page.objects.map((object) => ({
        key: object.key,
        size: object.size,
        etag: object.httpEtag,
        uploaded: object.uploaded.toISOString(),
      })),
      cursor: page.truncated ? page.cursor : null,
    });
  }
  if (!url.pathname.startsWith(`${objects}/`) || url.search) {
    return new Response(null, { status: 404 });
  }
  const key = sessionKey(url.pathname.slice(objects.length + 1));
  if (request.method === "PUT") {
    sessionSize(request);
    await env.SESSIONS.put(key, request.body);
    return new Response(null, { status: 204 });
  }
  if (request.method === "GET") {
    const object = await env.SESSIONS.get(key);
    if (!object) {
      return new Response(null, { status: 404 });
    }
    return new Response(object.body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(object.size),
        etag: object.httpEtag,
      },
    });
  }
  return new Response(null, { status: 405 });
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") {
    return Response.json({ ready: true });
  }
  if (!(await authorized(request, new Secret(env.ADMIN_TOKEN)))) {
    return new Response(null, { status: 401 });
  }
  if (url.pathname === "/sessions" || url.pathname.startsWith("/sessions/")) {
    return sessions(request, url, env);
  }
  const state = authority(env);
  if (url.pathname === "/authorizations" && request.method === "POST") {
    await state.installAuthorization(await input(request));
    return new Response(null, { status: 204 });
  }
  if (url.pathname === "/instances" && request.method === "POST") {
    const body = await input(request);
    if (typeof body.name !== "string") {
      throw new PolicyError("VM name is missing");
    }
    return Response.json(await state.register(body.name), { status: 201 });
  }
  if (url.pathname === "/instances" && request.method === "GET") {
    return Response.json(await state.instances());
  }
  const match =
    /^\/instances\/([0-9a-f-]{36})(?:\/(grants|start|logs|events))?$/.exec(
      url.pathname,
    );
  if (!match || url.search) {
    return new Response(null, { status: 404 });
  }
  const id = match[1] ?? "";
  const action = match[2];
  const agent = env.AGENTS.get(env.AGENTS.idFromName(id));
  if (!action && request.method === "GET") {
    const instance = await state.instance(id);
    return instance
      ? Response.json({ ...instance, running: await agent.running() })
      : new Response(null, { status: 404 });
  }
  if (!action && request.method === "DELETE") {
    const instance = await state.instance(id);
    if (!instance) {
      return new Response(null, { status: 404 });
    }
    if (!instance.disabled) {
      await state.disable(id);
    }
    await agent.stop();
    return new Response(null, { status: 204 });
  }
  if (action === "grants" && request.method === "PUT") {
    const body = await input(request);
    if (!Number.isSafeInteger(body.revision)) {
      throw new PolicyError("policy revision is missing");
    }
    return Response.json(
      await state.update(id, body.revision as number, body.grants),
    );
  }
  if (action === "start" && request.method === "POST") {
    await agent.start();
    return Response.json({ started: true, running: await agent.running() });
  }
  if (action === "logs" && request.method === "GET") {
    return Response.json(await state.logs(id, 100));
  }
  if (action === "events" && request.method === "GET") {
    return Response.json(await Promise.resolve(state.policyEvents(id, 100)));
  }
  return new Response(null, { status: 405 });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (
        error instanceof PolicyError ||
        (error instanceof Error && error.name === "PolicyError")
      ) {
        return Response.json({ error: error.message }, { status: 403 });
      }
      console.error("cog Cloudflare administration failed", error);
      return Response.json(
        { error: "administration unavailable" },
        { status: 503 },
      );
    }
  },
} satisfies ExportedHandler<Env>;
