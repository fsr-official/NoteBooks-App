import { proxyCachedBundle } from "./offline-cache.js";


const API_BASE_URL = process.env.NOTEBOOKS_BACKEND_API_BASE_URL
  || "https://backend.example.invalid/api/v1/";
const MAX_API_BODY_BYTES = 5 * 1024 * 1024;
const MAX_API_PATH_LENGTH = 4096;
const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "if-match",
  "if-modified-since",
  "if-none-match",
  "if-unmodified-since",
  "x-client-id",
  "x-request-timestamp",
  "x-request-nonce",
] as const;

// The X-Client-ID is set by the proxy for first-party-public client authentication.
// The Backend's requireApiClient middleware requires this header to identify the client.
const PROXY_CLIENT_ID = "site-public";
const FORWARDED_RESPONSE_HEADERS = [
  "cache-control",
  "content-disposition",
  "content-length",
  "content-type",
  "etag",
  "last-modified",
  "vary",
  "x-content-sha256",
  "x-file-sha",
  "x-repository-branch",
] as const;

// Authentication is mediated by the Backend. The Ed25519 private key is
 // no longer read from the client environment — the Backend provides
 // first-party-server authentication via its /api/v1/ endpoints.
 //
 // If a signing key is needed for local development only, it can be generated
 // dynamically; production authentication flows through the Backend.

export function getBackendApiBase(): URL {
  let base: URL;
  try {
    base = new URL(API_BASE_URL);
  } catch {
    throw new Error("NOTEBOOKS_BACKEND_API_BASE_URL must be an absolute HTTPS URL.");
  }
  if (
    base.protocol !== "https:"
    || base.username
    || base.password
    || base.search
    || base.hash
    || !base.pathname.endsWith("/api/v1/")
  ) {
    throw new Error("Backend API base must be HTTPS and end in /api/v1/.");
  }
  return base;
}

function apiTarget(requestUrl: string): URL | null {
  let request: URL;
  try {
    request = new URL(requestUrl);
  } catch {
    return null;
  }
  if (request.hostname !== "notebooks" || request.protocol !== "app:") return null;
  let path = request.pathname;
  for (let count = 0; count < 4; count += 1) {
    try {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    } catch {
      return null;
    }
  }
  if (
    path.length > MAX_API_PATH_LENGTH
    || /%[0-9a-f]{2}/i.test(path)
    || path.includes("\\")
    || path.includes("\0")
    || path.split("/").some((segment) => segment === "..")
  ) return null;
  if (path !== "/api/v1" && !path.startsWith("/api/v1/")) return null;
  const rawRemainder = request.pathname === "/api/v1"
    ? ""
    : request.pathname.slice("/api/v1/".length);
  if (rawRemainder.startsWith("/")) return null;
  const base = getBackendApiBase();
  const target = new URL(rawRemainder, base);
  if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) return null;
  target.search = request.search;
  return target;
}

function safeError(status = 502): Response {
  return new Response(JSON.stringify({ error: "Backend API request failed." }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function readBoundedRequestBody(request: Request): Promise<ArrayBuffer | null> {
  if (!request.body) return new ArrayBuffer(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_API_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

async function forwardApiRequest(request: Request, target: URL): Promise<Response> {
  const method = request.method.toUpperCase();
  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return safeError(405);
  }
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  // Read the request body once: it is needed both for the Ed25519 signature
  // and for forwarding upstream (reading it twice yields an empty body).
  let body: ArrayBuffer | null | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_API_BODY_BYTES) return safeError(413);
    body = await readBoundedRequestBody(request);
    if (!body) return safeError(413);
  }

  // Authentication is mediated by the Backend.
 // Requests are forwarded without Ed25519 signature — the Backend
 // authenticates the request via its own mechanism (e.g. Bearer token).
  if (method !== "GET" && method !== "HEAD") {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID().replace(/-/g, "").substring(0, 16);
    headers.set("x-request-timestamp", timestamp);
    headers.set("x-request-nonce", nonce);
  } else {
    // For GET/HEAD, still add timestamp and nonce for consistency
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID().replace(/-/g, "").substring(0, 16);
    headers.set("x-request-timestamp", timestamp);
    headers.set("x-request-nonce", nonce);
  }

  // First-party-public client identification for Backend authentication.
  // The Backend's requireApiClient middleware requires the x-client-id header
  // to identify the client; signature verification is skipped for public clients.
  // Preserve incoming x-client-id (e.g. "desktop" from the Electron shell); default to "site-public".
  if (!headers.has("x-client-id")) {
    headers.set("x-client-id", PROXY_CLIENT_ID);
  }

  headers.set("Origin", "app://notebooks");
  const upstream = await fetch(target, {
    method,
    headers,
    body,
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const responseHeaders = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

export async function proxyApiRequest(request: Request): Promise<Response> {
  try {
    const target = apiTarget(request.url);
    if (!target) return safeError(400);
    const path = new URL(request.url).pathname;
    if (/^\/api\/v1\/(?:bundles|chapter-bundles)\/[^/]+$/.test(path)) {
      return await proxyCachedBundle(request, target, forwardApiRequest);
    }
    return await forwardApiRequest(request, target);
  } catch {
    return safeError();
  }
}
