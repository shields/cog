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
  authorize,
  classify,
  denial,
  isBlockedResponseHeader,
  inspectedBody,
  isHealthCheck,
  namesGitHubHost,
  PolicyError,
  pullRequest,
  requireIdentityEncoding,
  requireNoGetOrHeadBody,
  rewriteLinks,
  PushDenied,
  PushParser,
  type Access,
  type Classification,
} from "../gateway/policy.ts";
import type { Secret } from "../gateway/secret.ts";

export interface OutboundAuthority {
  allow(
    instanceId: string,
    classification: Classification,
  ): Promise<{ requestId: string; token: Secret | null; access: Access }>;
  deny(
    instanceId: string,
    classification: Classification | null,
    reason: string,
  ): Promise<string>;
  finish(
    requestId: string,
    status: number | null,
    durationMs: number,
    outcome: "completed" | "gateway-error" | "denied",
  ): Promise<void>;
}

// An agent at work sends these; an idle one still sends telemetry and polls,
// so other requests do not keep a container running.
const modelRequests = new Set([
  "POST api.anthropic.com /v1/messages",
  "POST chatgpt.com /backend-api/codex/responses",
]);

export function isModelRequest(request: Request): boolean {
  const url = URL.parse(request.url);
  return (
    url?.protocol === "https:" &&
    modelRequests.has(`${request.method} ${url.hostname} ${url.pathname}`)
  );
}

const forwardedHeaders = [
  "accept",
  "content-type",
  "user-agent",
  "git-protocol",
  "if-none-match",
  "range",
  "x-github-api-version",
] as const;

// A read of the guest's own request body failed, as it does when the guest
// disconnects before the body ends. That is not a failure of the gateway.
class RequestBodyError extends Error {
  constructor(cause: unknown) {
    super("request body failed", { cause });
    this.name = "RequestBodyError";
  }
}

async function nextChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
  try {
    return await reader.read();
  } catch (error) {
    throw new RequestBodyError(error);
  }
}

async function bodyForPolicy(
  request: Request,
  limit: number,
  instanceId?: string,
): Promise<Uint8Array> {
  requireIdentityEncoding(request.headers.get("content-encoding"));
  if (!request.body) {
    return new Uint8Array();
  }
  const reader = request.clone().body?.getReader();
  if (!reader) {
    return new Uint8Array();
  }
  // The result is a copy of the filled part, so that this limit-sized buffer is
  // not held while the request is forwarded.
  const buffered = new Uint8Array(limit + 1);
  const parser = instanceId === undefined ? null : new PushParser(instanceId);
  let length = 0;
  let failed = false;
  try {
    for (;;) {
      const { done, value } = await nextChunk(reader);
      if (done) {
        return buffered.slice(0, length);
      }
      const remaining = buffered.length - length;
      buffered.set(value.subarray(0, remaining), length);
      length += Math.min(value.length, remaining);
      if (
        parser !== null &&
        parser.parse(buffered.subarray(0, length)) !== null
      ) {
        return buffered.slice(0, length);
      }
      if (length > limit) {
        throw new PolicyError("request prefix is too large");
      }
    }
  } catch (error) {
    failed = error instanceof RequestBodyError;
    throw error;
  } finally {
    // Cancelling a stream that has failed rejects with that failure.
    if (!failed) {
      void reader.cancel().catch((error: unknown) => {
        console.error("cog: inspection stream cancellation failed", error);
      });
    }
  }
}

async function drained(request: Request, limit: number): Promise<boolean> {
  const reader = request.body?.getReader();
  if (!reader) {
    return true;
  }
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return true;
      }
      length += value.length;
      if (length > limit) {
        return false;
      }
    }
  } finally {
    void reader.cancel().catch((error: unknown) => {
      console.error("cog: denied body cancellation failed", error);
    });
  }
}

// A RequestInit dictionary cannot give a GET or HEAD a body, even the empty one
// that an incoming Content-Length: 0 produces.
function initBody(request: Request): ReadableStream<Uint8Array> | null {
  const method = request.method.toUpperCase();
  return method === "GET" || method === "HEAD" ? null : request.body;
}

function upstreamRequest(
  request: Request,
  url: URL,
  token: Secret | null,
  forwardEncoding: boolean,
  rebuilt: Uint8Array<ArrayBuffer> | null,
): Request {
  const headers = new Headers();
  for (const name of forwardedHeaders) {
    const value = request.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  const encoding = request.headers.get("content-encoding");
  if (forwardEncoding && encoding !== null) {
    headers.set("content-encoding", encoding);
  }
  if (token !== null) {
    headers.set(
      "authorization",
      url.hostname === "github.com"
        ? `Basic ${btoa(`x-access-token:${token.reveal()}`)}`
        : `Bearer ${token.reveal()}`,
    );
  }
  if (rebuilt !== null) {
    headers.set("content-type", "application/json");
  }
  return new Request(url.href, {
    method: request.method,
    headers,
    body: rebuilt ?? initBody(request),
    redirect: "manual",
  });
}

function downstreamResponse(
  response: Response,
  classification: Classification,
): Response {
  const headers = new Headers();
  for (const [name, value] of response.headers) {
    if (!isBlockedResponseHeader(name)) {
      headers.set(
        name,
        name === "link" ? rewriteLinks(value, classification) : value,
      );
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function handleOutbound(
  request: Request,
  instanceId: string,
  authority: OutboundAuthority,
  forward: (request: Request) => Promise<Response> = fetch,
): Promise<Response> {
  // In workerd, request.url and copies made from the request keep the client's
  // spelling, and fetch can resolve that spelling to a different host than URL
  // does, so only url.href is ever forwarded.
  const url = URL.parse(request.url);
  // A URL that does not parse cannot be shown to name another host, so it goes
  // on to the denial below.
  if (url !== null && !namesGitHubHost(url.hostname)) {
    // Codex falls back to HTTP for a thread whose WebSocket attempt is refused
    // with 426, as the Mac's gateway refuses it, and only its HTTP requests
    // show the container's keep-alive that an agent is at work.
    if (url.hostname === "chatgpt.com" && request.headers.has("upgrade")) {
      return new Response(null, {
        status: 426,
        headers: { "content-length": "0" },
      });
    }
    return forward(
      request.url === url.href ? request : new Request(url.href, request),
    );
  }
  const started = Date.now();
  let classification: Classification | null = null;
  let requestId: string | null = null;
  try {
    if (url === null) {
      throw new PolicyError("invalid request URL");
    }
    if (url.protocol !== "https:" || url.port || url.username || url.password) {
      throw new PolicyError("GitHub requests must use HTTPS");
    }
    const target = `${url.pathname}${url.search}`;
    const inspected = inspectedBody(url.hostname, request.method, target);
    const body =
      inspected === null
        ? undefined
        : await bodyForPolicy(
            request,
            1_048_576,
            inspected === "push" ? instanceId : undefined,
          );
    classification = classify(
      {
        host: url.hostname,
        method: request.method,
        target,
        ...(body ? { body } : {}),
      },
      instanceId,
    );
    // The gateway denies these too, so the two transports agree on what a VM
    // may send.
    requireNoGetOrHeadBody(
      request.method,
      request.headers.get("transfer-encoding"),
      request.headers.get("content-length"),
    );
    const allowed = await authority.allow(instanceId, classification);
    requestId = allowed.requestId;
    if (allowed.access === "anonymous") {
      authorize(null, classification.operation);
    } else if (!allowed.token?.reveal()) {
      throw new Error("repository authorization is unavailable");
    }
    if (isHealthCheck(classification)) {
      await authority.finish(requestId, 200, Date.now() - started, "completed");
      return new Response("cog ready\n", { status: 200 });
    }
    const response = await forward(
      upstreamRequest(
        request,
        url,
        allowed.access === "anonymous" ||
          classification.operation === "public.read"
          ? null
          : allowed.token,
        classification.operation === "git.read" && request.method === "POST",
        classification.operation === "pull.create"
          ? pullRequest(body ?? new Uint8Array(), instanceId).body
          : null,
      ),
    );
    await authority.finish(
      requestId,
      response.status,
      Date.now() - started,
      "completed",
    );
    return downstreamResponse(response, classification);
  } catch (error) {
    if (!(error instanceof PolicyError || error instanceof RequestBodyError)) {
      console.error("cog: gateway request failed", error);
    }
    const reason =
      error instanceof PolicyError ? error.message : "gateway request failed";
    const respond = (
      status: number,
      message: string,
      id: string | null,
    ): Response => {
      const { contentType, body } = denial(
        url?.hostname ?? "",
        url?.pathname ?? "",
        message,
        id,
      );
      return new Response(body, {
        status,
        headers: { "content-type": contentType },
      });
    };
    try {
      if (requestId === null) {
        requestId = await authority.deny(instanceId, classification, reason);
        await authority.finish(requestId, null, Date.now() - started, "denied");
      } else {
        await authority.finish(
          requestId,
          null,
          Date.now() - started,
          "gateway-error",
        );
      }
    } catch (auditError) {
      console.error("cog audit failure", auditError);
      return respond(503, "gateway audit unavailable", null);
    }
    if (
      // git keeps sending after a 200 and shows a transport error, not these
      // ref statuses, unless the whole body is read.
      error instanceof PushDenied &&
      error.report !== null
    ) {
      let bodyDrained: boolean;
      try {
        bodyDrained = await drained(request, 67_108_864);
      } catch {
        bodyDrained = false;
      }
      if (bodyDrained) {
        return new Response(error.report, {
          status: 200,
          headers: {
            "content-type": "application/x-git-receive-pack-result",
            "cache-control": "no-cache",
          },
        });
      }
    }
    return respond(error instanceof PolicyError ? 403 : 503, reason, requestId);
  }
}
