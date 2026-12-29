/**
 * A minimal MCP client for hosts that have no MCP connection of their own.
 * SayMesh speaks stateless MCP 2026-07-28, so a tool call is one POST with no
 * session to set up. The caller supplies a fresh access token per call; this
 * file never stores one.
 */
import { isObject, listOf, type Fields, type ToolAnswer } from "./saymesh.ts";

/** The MCP protocol revision this client speaks. */
export const protocolVersion = "2026-07-28";

/** A JSON value as a tool argument. */
export type Json =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

/** SayMesh refused the credential, or there is none: the person must sign in again. */
export class SignInRequired extends Error {
  override readonly name = "SignInRequired";
}

/** Token reading or OAuth renewal failed transiently (timeout, 5xx, network); distinct from MCP long-wait cuts. */
export class TokenRenewalError extends Error {
  override readonly name = "TokenRenewalError";
}

/** Default timeout for control-plane requests such as tools/list. */
export const defaultTimeoutMillis = 5_000;

/** Default timeout for OAuth token refresh so rotating refresh tokens are not cut off mid-flight. */
export const defaultRefreshTimeoutMillis = 30_000;

/** OAuth token-endpoint error codes that mean the stored sign-in is permanently refused. */
export const oauthRefusalCodes = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "invalid_token",
  "access_denied",
]);

/** True only when `text` parses as a JSON object whose `error` field is in `oauthRefusalCodes`. */
export const isOAuthRefusalBody = (text: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed)) return false;
    const code = new Map(Object.entries(parsed)).get("error");
    return String(code) === code && oauthRefusalCodes.has(code);
  } catch {
    return false;
  }
};

const tokenRequestHttpPattern = /Token request failed: HTTP (\d{3})\b/i;
/** The error code oauth.ts writes after the status, such as `(invalid_grant)`. */
const errorCodePattern = /^\(([a-z_]+)\)/;
const explicitRefusalMessagePattern =
  /SayMesh sign-in is from an older version|run \/login saymesh|The SayMesh sign-in cannot be renewed|This SayMesh connection cannot be renewed|connect SayMesh again/i;

/** True when a token-read or renewal error means the person must sign in again (not a transient timeout/outage). */
export const isSignInRefusal = (cause: unknown): boolean => {
  let current: unknown = cause;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof SignInRequired) return true;
    if (!(current instanceof Error)) return false;
    if (current.name === "SignInRequired") return true;
    const msg = current.message;
    if (explicitRefusalMessagePattern.test(msg)) return true;
    const match = tokenRequestHttpPattern.exec(msg);
    if (match !== null) {
      const status = match[1];
      if (status === "401") return true;
      if (status === "400") {
        const tail = msg.slice(match.index + match[0].length).trimStart();
        const code = errorCodePattern.exec(tail)?.[1];
        if (code !== undefined && oauthRefusalCodes.has(code)) return true;
        // Older plugins wrote the token endpoint's JSON answer here instead.
        if (tail.startsWith("{") && isOAuthRefusalBody(tail)) {
          return true;
        }
      }
    }
    current = current.cause;
  }
  return false;
};

/** Maximum delay accepted by Node's setTimeout (32-bit signed integer). */
const maxTimerMillis = 2_147_483_647;

/**
 * Runs `work` with an AbortSignal that fires after `timeoutMillis` (or when
 * `callerSignal` aborts). The timer is unref'd and cleared as soon as `work`
 * settles, and late rejections after timeout are swallowed so they never
 * surface as unhandled rejections.
 */
export const withTimeout = <T>(
  timeoutMillis: number,
  label: string,
  work: (signal: AbortSignal) => Promise<T>,
  callerSignal?: AbortSignal,
): Promise<T> => {
  if (!Number.isFinite(timeoutMillis) || timeoutMillis <= 0) {
    return Promise.reject(new RangeError(`${label} timeout must be a positive finite number.`));
  }
  const effectiveTimeoutMillis = Math.min(timeoutMillis, maxTimerMillis);
  if (callerSignal?.aborted === true) {
    return Promise.reject(
      callerSignal.reason instanceof Error
        ? callerSignal.reason
        : new Error(`${label} was cancelled.`),
    );
  }
  const controller = new AbortController();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;

  return new Promise<T>((resolve, reject) => {
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onCallerAbort !== undefined && callerSignal !== undefined) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
      outcome();
    };

    const abort = (error: Error) => {
      finish(() => reject(error));
      controller.abort(error);
    };

    if (callerSignal !== undefined) {
      onCallerAbort = () =>
        abort(
          callerSignal.reason instanceof Error
            ? callerSignal.reason
            : new Error(`${label} was cancelled.`),
        );
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    timer = setTimeout(() => {
      abort(new Error(`${label} timed out after ${effectiveTimeoutMillis}ms.`));
    }, effectiveTimeoutMillis);
    timer.unref?.();

    let pending: Promise<T>;
    try {
      pending = work(controller.signal);
    } catch (cause) {
      finish(() => reject(cause));
      return;
    }

    pending.then(
      (value) => finish(() => resolve(value)),
      (cause) => finish(() => reject(cause)),
    );
  });
};

/** The part of an HTTP response this client reads; the global fetch's Response fits. */
export interface HttpResponse {
  readonly status: number;
  readonly headers: { readonly get: (name: string) => string | null };
  readonly text: () => Promise<string>;
}
/** The request this client sends. */
export interface HttpRequest {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal?: AbortSignal;
}
/** The global fetch, or a test double. */
export type Fetch = (url: string, init: HttpRequest) => Promise<HttpResponse>;

/** Where and as whom to call. */
export interface Endpoint {
  /** SayMesh's MCP URL, e.g. https://app.saymesh.com/mcp. */
  readonly url: string;
  /** A current access token, or null when the person has not signed in. */
  readonly token: () => Promise<string | null>;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly fetch: Fetch;
}

/** A JSON object, as tools/list describes an input schema. */
export type JsonObject = { readonly [key: string]: Json };

/** True for a value JSON can carry; used on parsed payloads before they reach a host. */
export const isJson = (value: unknown): value is Json => {
  if (value === null || value === true || value === false) return true;
  if (String(value) === value) return true;
  if (Number(value) === value) return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  return isObject(value) && Object.values(value).every(isJson);
};
const isJsonObject = (value: unknown): value is JsonObject =>
  isObject(value) && !Array.isArray(value) && isJson(value);

const readAnswer = (fields: Fields): ToolAnswer => {
  const content = listOf(fields, "content").flatMap((block) => {
    if (!isObject(block)) return [];
    const entry: Fields = new Map(Object.entries(block));
    const type = entry.get("type");
    const text = entry.get("text");
    if (String(type) !== type) return [];
    return String(text) === text ? [{ type, text }] : [{ type }];
  });
  const structured = fields.get("structuredContent");
  const isError = fields.get("isError") === true;
  return structured === undefined
    ? { isError, content }
    : { isError, content, structuredContent: structured };
};

/** The fields of a parsed JSON object, or null for anything else. */
const objectIn = (text: string): Fields | null => {
  const parsed: unknown = JSON.parse(text);
  return isObject(parsed) ? new Map(Object.entries(parsed)) : null;
};

/** The JSON-RPC message in a response body, whether sent as JSON or as a finite event stream. */
const messageOf = (text: string, contentType: string | null): Fields | null => {
  if (contentType?.includes("text/event-stream") !== true) return objectIn(text);
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const message = objectIn(line.slice(6));
    if (message !== null && (message.has("result") || message.has("error"))) return message;
  }
  return null;
};

let requests = 0;

/** One JSON-RPC request; resolves to its result. Rejects with SignInRequired when there is no usable credential. */
const request = async (
  endpoint: Endpoint,
  method: "tools/call" | "tools/list",
  name: string | null,
  params: { readonly [key: string]: Json },
  signal?: AbortSignal,
): Promise<Fields> => {
  let token: string | null;
  try {
    token = await endpoint.token();
  } catch (cause) {
    if (
      cause instanceof SignInRequired ||
      cause instanceof TokenRenewalError ||
      (cause instanceof Error &&
        (cause.name === "SignInRequired" || cause.name === "TokenRenewalError"))
    ) {
      throw cause;
    }
    throw new TokenRenewalError(cause instanceof Error ? cause.message : String(cause), {
      cause,
    });
  }
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Request was cancelled.");
  }
  if (token === null) throw new SignInRequired("Sign in to SayMesh first.");
  const routing: Readonly<Record<string, string>> = name === null ? {} : { "Mcp-Name": name };
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: (requests += 1),
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": protocolVersion,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": {
          name: endpoint.clientName,
          version: endpoint.clientVersion,
        },
      },
    },
  });
  const baseInit: HttpRequest = {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocolVersion,
      "Mcp-Method": method,
      ...routing,
    },
    body,
  };
  const init: HttpRequest = signal === undefined ? baseInit : { ...baseInit, signal };
  const response = await endpoint.fetch(endpoint.url, init);
  if (response.status === 401) throw new SignInRequired("SayMesh did not accept the sign-in.");
  const text = await response.text();
  let message: Fields | null;
  try {
    message = messageOf(text, response.headers.get("content-type"));
  } catch {
    throw new Error(`SayMesh answered HTTP ${response.status} with an unreadable body.`);
  }
  if (message === null)
    throw new Error(`SayMesh answered HTTP ${response.status} without a result.`);
  const error = message.get("error");
  if (isObject(error)) {
    const detail = new Map(Object.entries(error)).get("message");
    throw new Error(`SayMesh refused the call: ${String(detail ?? "unknown error")}`);
  }
  const result = message.get("result");
  if (!isObject(result)) throw new Error(`SayMesh answered ${method} without a result.`);
  return new Map(Object.entries(result));
};

/** Calls one SayMesh tool. */
export const callTool = async (
  endpoint: Endpoint,
  name: string,
  args: Json,
): Promise<ToolAnswer> => {
  return readAnswer(await request(endpoint, "tools/call", name, { name, arguments: args }));
};

/** One tool SayMesh offers, as tools/list describes it. */
export interface ToolInfo {
  readonly name: string;
  readonly title: string | null;
  readonly description: string;
  /** JSON Schema of the arguments, passed through to the host unchanged. */
  readonly inputSchema: JsonObject;
}

/** Options for listing SayMesh tools. */
export interface ListToolsOptions {
  readonly timeoutMillis?: number;
  readonly signal?: AbortSignal;
}

/** The tools SayMesh offers this connection. */
export const listTools = async (
  endpoint: Endpoint,
  options: ListToolsOptions = {},
): Promise<ReadonlyArray<ToolInfo>> => {
  const timeoutMillis = options.timeoutMillis ?? defaultTimeoutMillis;
  const result = await withTimeout(
    timeoutMillis,
    "Listing SayMesh tools",
    (signal) => request(endpoint, "tools/list", null, {}, signal),
    options.signal,
  );
  return listOf(result, "tools").flatMap((entry) => {
    if (!isObject(entry)) return [];
    const fields: Fields = new Map(Object.entries(entry));
    const name = fields.get("name");
    const description = fields.get("description");
    const title = fields.get("title");
    const schema = fields.get("inputSchema");
    if (String(name) !== name || !isJsonObject(schema)) return [];
    return [
      {
        name,
        title: String(title) === title ? title : null,
        description: String(description) === description ? description : "",
        inputSchema: schema,
      },
    ];
  });
};
