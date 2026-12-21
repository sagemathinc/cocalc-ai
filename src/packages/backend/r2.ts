/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { createHash, createHmac } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { trimTrailingSlashes } from "@cocalc/util/linear-text";

const REQUEST_MAX_ATTEMPTS = 4;
const REQUEST_RETRY_BASE_DELAY_MS = 1000;
const OBJECT_IO_MAX_ATTEMPTS = 3;
const OBJECT_IO_RETRY_BASE_DELAY_MS = 5000;
const execFile = promisify(execFileCb);

export interface R2ObjectStoreAuth {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region?: string;
  /** for a temporary credential: sent (and signed) as x-amz-security-token */
  sessionToken?: string;
}

export type R2RequestMethod = "GET" | "HEAD" | "PUT" | "POST" | "DELETE";

type R2QueryValue = string | number | boolean | undefined;

export type SignedR2Request = {
  parsed: URL;
  url: string;
  canonicalUri: string;
  canonicalQuery: string;
  headers: Record<string, string>;
};

type RequestResponse = {
  statusCode: number;
  body: Buffer;
  headers: Record<string, string | string[] | undefined>;
};

type RetryableError = Error & {
  code?: string;
  retryable?: boolean;
  statusCode?: number;
};

/** The error a cancelled request rejects with (never retried). */
function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  const err = new Error(
    reason instanceof Error ? reason.message : "R2 request aborted",
  ) as RetryableError;
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  err.retryable = false;
  return err;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function isAbortError(err: unknown): boolean {
  return (err as RetryableError)?.code === "ABORT_ERR";
}

/** A wait between retries that ends early (rejecting) when aborted. */
function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return delay(ms) as Promise<void>;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function retryOperation<T>({
  label,
  maxAttempts,
  baseDelayMs,
  isRetryable,
  fn,
  signal,
}: {
  label: string;
  maxAttempts: number;
  baseDelayMs: number;
  isRetryable: (err: unknown) => boolean;
  fn: (attempt: number) => Promise<T>;
  signal?: AbortSignal;
}): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfAborted(signal);
    try {
      return await fn(attempt);
    } catch (err) {
      if (
        attempt === maxAttempts ||
        isAbortError(err) ||
        signal?.aborted ||
        !isRetryable(err)
      ) {
        throw signal?.aborted ? abortError(signal) : err;
      }
      const waitMs = baseDelayMs * attempt;
      await abortableDelay(waitMs, signal);
    }
  }
  throw new Error(`unreachable retry state for ${label}`);
}

function isRetryableRequestError(err: unknown): boolean {
  const code = (err as RetryableError)?.code;
  if (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "ENETUNREACH" ||
    code === "EHOSTUNREACH" ||
    code === "UND_ERR_SOCKET"
  ) {
    return true;
  }
  const message = `${(err as Error)?.message || err || ""}`;
  return (
    /bad record mac/i.test(message) ||
    /socket hang up/i.test(message) ||
    /Client network socket disconnected/i.test(message)
  );
}

function isRetryableObjectIoError(err: unknown): boolean {
  return (
    isRetryableRequestError(err) ||
    (typeof err === "object" &&
      err != null &&
      Boolean((err as RetryableError).retryable))
  );
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalizePath(bucket: string, key: string): string {
  const parts = [bucket, ...`${key}`.split("/").filter(Boolean)];
  return `/${parts.map(encodeRfc3986).join("/")}`;
}

function canonicalizeQuery(
  query: Record<string, R2QueryValue> | undefined,
): string {
  const entries = Object.entries(query ?? {})
    .filter(([, value]) => value != null)
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(`${value}`)])
    .sort(([aKey, aValue], [bKey, bValue]) =>
      aKey === bKey ? aValue.localeCompare(bValue) : aKey.localeCompare(bKey),
    );
  return entries.map(([key, value]) => `${key}=${value}`).join("&");
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(
  key: string | Buffer,
  data: string,
  encoding?: "hex",
): Buffer | string {
  const hash = createHmac("sha256", key).update(data, "utf8");
  return encoding ? hash.digest(encoding) : hash.digest();
}

function getSignatureKey(
  secret: string,
  dateStamp: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp) as Buffer;
  const kRegion = hmac(kDate, region) as Buffer;
  const kService = hmac(kRegion, service) as Buffer;
  return hmac(kService, "aws4_request") as Buffer;
}

export function signR2Request({
  auth,
  method,
  key = "",
  payloadSha256,
  query,
  extraHeaders = {},
  bucketInPath = true,
}: {
  auth: R2ObjectStoreAuth;
  method: R2RequestMethod;
  key?: string;
  payloadSha256: string;
  query?: Record<string, R2QueryValue>;
  extraHeaders?: Record<string, string | number | undefined>;
  bucketInPath?: boolean;
}): SignedR2Request {
  const parsed = new URL(auth.endpoint);
  if (parsed.protocol !== "https:") {
    throw new Error("R2 endpoint must use https");
  }
  const endpointPath =
    parsed.pathname && parsed.pathname !== "/"
      ? trimTrailingSlashes(parsed.pathname)
      : "";
  const host = parsed.host;
  const bucketPath = bucketInPath ? canonicalizePath(auth.bucket, key) : "/";
  const canonicalUri = `${endpointPath}${bucketPath}`;
  const canonicalQuery = canonicalizeQuery(query);
  const region = auth.region ?? "auto";
  const service = "s3";
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host,
    "x-amz-content-sha256": payloadSha256,
    "x-amz-date": amzDate,
  };
  if (auth.sessionToken) headers["x-amz-security-token"] = auth.sessionToken;
  for (const [name, value] of Object.entries(extraHeaders)) {
    if (value == null) continue;
    headers[name.toLowerCase()] = `${value}`;
  }
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${String(headers[name]).trim()}\n`)
    .join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join("\n");
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");
  const signingKey = getSignatureKey(
    auth.secretKey,
    dateStamp,
    region,
    service,
  );
  const signature = hmac(signingKey, stringToSign, "hex") as string;
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${auth.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return {
    parsed,
    url: `${parsed.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`,
    canonicalUri,
    canonicalQuery,
    headers,
  };
}

function createHttpStatusError(
  statusCode: number,
  body: Buffer,
): RetryableError {
  const err = new Error(
    `R2 request failed (${statusCode}): ${body.toString("utf8")}`,
  ) as RetryableError;
  err.statusCode = statusCode;
  err.retryable = statusCode === 429 || statusCode >= 500;
  return err;
}

async function sendRequest({
  method,
  signed,
  body,
  createBodyStream,
  label,
  signal,
}: {
  method: R2RequestMethod;
  signed: SignedR2Request;
  body?: Buffer;
  createBodyStream?: () => NodeJS.ReadableStream;
  label: string;
  /** cancels the request (also while waiting for or reading the
   * response, and between retries) */
  signal?: AbortSignal;
}): Promise<RequestResponse> {
  for (let attempt = 1; attempt <= REQUEST_MAX_ATTEMPTS; attempt += 1) {
    const family = attempt >= 2 ? 4 : undefined;
    throwIfAborted(signal);
    try {
      return await new Promise((resolveRaw, rejectRaw) => {
        let onAbort: (() => void) | undefined;
        const done = () => {
          if (onAbort) signal?.removeEventListener("abort", onAbort);
        };
        const resolve = (value: RequestResponse) => {
          done();
          resolveRaw(value);
        };
        const reject = (err: unknown) => {
          done();
          rejectRaw(err);
        };
        const req = https.request(
          {
            method,
            protocol: signed.parsed.protocol,
            host: signed.parsed.hostname,
            port: signed.parsed.port ? Number(signed.parsed.port) : undefined,
            path: signed.canonicalQuery
              ? `${signed.canonicalUri}?${signed.canonicalQuery}`
              : signed.canonicalUri,
            headers: signed.headers,
            family,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("error", reject);
            res.on("data", (chunk) =>
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
            );
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks),
                headers: res.headers,
              });
            });
          },
        );
        req.on("error", reject);
        if (signal) {
          onAbort = () => {
            const err = abortError(signal);
            req.destroy(err);
            reject(err);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }
        // Keepalive probes keep a quiet connection (a server-side copy) alive
        // through NAT and idle timeouts.
        req.on("socket", (socket) => socket.setKeepAlive(true, 15_000));
        if (body != null) {
          req.end(body);
          return;
        }
        if (createBodyStream != null) {
          const bodyStream = createBodyStream();
          bodyStream.on("error", (err) => req.destroy(err));
          req.on("close", () => (bodyStream as any).destroy?.());
          bodyStream.pipe(req);
          return;
        }
        req.end();
      });
    } catch (err) {
      if (
        attempt === REQUEST_MAX_ATTEMPTS ||
        isAbortError(err) ||
        signal?.aborted ||
        !isRetryableRequestError(err)
      ) {
        throw signal?.aborted ? abortError(signal) : err;
      }
      const waitMs = REQUEST_RETRY_BASE_DELAY_MS * attempt;
      await abortableDelay(waitMs, signal);
    }
  }
  throw new Error(`unreachable request state for ${label}`);
}

export async function sendR2Request({
  auth,
  method,
  key = "",
  query,
  payload,
  payloadSha256,
  extraHeaders = {},
  createBodyStream,
  bucketInPath = true,
  label,
  signal,
}: {
  auth: R2ObjectStoreAuth;
  method: R2RequestMethod;
  key?: string;
  query?: Record<string, R2QueryValue>;
  payload?: Buffer | string;
  payloadSha256?: string;
  extraHeaders?: Record<string, string | number | undefined>;
  createBodyStream?: () => NodeJS.ReadableStream;
  bucketInPath?: boolean;
  label: string;
  /** cancels the request and its retries */
  signal?: AbortSignal;
}): Promise<RequestResponse> {
  const bodyBuffer =
    payload == null
      ? undefined
      : Buffer.isBuffer(payload)
        ? payload
        : Buffer.from(payload);
  return await retryOperation({
    label,
    maxAttempts: OBJECT_IO_MAX_ATTEMPTS,
    baseDelayMs: OBJECT_IO_RETRY_BASE_DELAY_MS,
    isRetryable: isRetryableObjectIoError,
    signal,
    fn: async () => {
      const signed = signR2Request({
        auth,
        method,
        key,
        query,
        payloadSha256:
          payloadSha256 ?? sha256Hex(bodyBuffer == null ? "" : bodyBuffer),
        extraHeaders,
        bucketInPath,
      });
      const response = await sendRequest({
        method,
        signed,
        body: bodyBuffer,
        createBodyStream,
        label,
        signal,
      });
      if (response.statusCode === 429 || response.statusCode >= 500) {
        throw createHttpStatusError(response.statusCode, response.body);
      }
      return response;
    },
  });
}

function shouldUseCurlForUpload(filePath?: string): boolean {
  return (
    !!filePath &&
    process.platform === "darwin" &&
    process.env.COCALC_R2_DISABLE_CURL_UPLOAD !== "1"
  );
}

export async function putR2ObjectFromFile({
  auth,
  key,
  filePath,
  contentType,
  cacheControl,
  payloadSha256,
  contentLength,
}: {
  auth: R2ObjectStoreAuth;
  key: string;
  filePath: string;
  contentType?: string;
  cacheControl?: string;
  payloadSha256: string;
  contentLength?: number;
}): Promise<void> {
  await retryOperation({
    label: `R2 PUT ${key}`,
    maxAttempts: OBJECT_IO_MAX_ATTEMPTS,
    baseDelayMs: OBJECT_IO_RETRY_BASE_DELAY_MS,
    isRetryable: isRetryableObjectIoError,
    fn: async () => {
      const bytes = contentLength ?? (await stat(filePath)).size;
      const signed = signR2Request({
        auth,
        method: "PUT",
        key,
        payloadSha256,
        extraHeaders: {
          "content-type": contentType,
          "cache-control": cacheControl,
          "content-length": bytes,
        },
      });

      if (shouldUseCurlForUpload(filePath)) {
        const args = [
          "--fail-with-body",
          "--silent",
          "--show-error",
          "--http1.1",
          "--ipv4",
          "--retry",
          "4",
          "--retry-all-errors",
          "--retry-delay",
          "1",
          "--request",
          "PUT",
          "--upload-file",
          filePath,
        ];
        for (const [name, value] of Object.entries(signed.headers)) {
          args.push("-H", `${name}: ${value}`);
        }
        args.push(`${signed.parsed.origin}${signed.canonicalUri}`);
        try {
          await execFile("curl", args, { maxBuffer: 10 * 1024 * 1024 });
          return;
        } catch (err: any) {
          const detail =
            `${err?.stderr || err?.stdout || err?.message || err}`.trim();
          throw new Error(detail || `curl upload failed for ${key}`);
        }
      }

      const response = await sendRequest({
        method: "PUT",
        signed,
        createBodyStream: () => createReadStream(filePath),
        label: `R2 PUT ${key}`,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw createHttpStatusError(response.statusCode, response.body);
      }
    },
  });
}

export async function getR2ObjectToFile({
  auth,
  key,
  outputPath,
}: {
  auth: R2ObjectStoreAuth;
  key: string;
  outputPath: string;
}): Promise<{ sha256: string; bytes: number }> {
  return await retryOperation({
    label: `R2 GET ${key}`,
    maxAttempts: OBJECT_IO_MAX_ATTEMPTS,
    baseDelayMs: OBJECT_IO_RETRY_BASE_DELAY_MS,
    isRetryable: isRetryableObjectIoError,
    fn: async () => {
      for (
        let requestAttempt = 1;
        requestAttempt <= REQUEST_MAX_ATTEMPTS;
        requestAttempt += 1
      ) {
        const signed = signR2Request({
          auth,
          method: "GET",
          key,
          payloadSha256: sha256Hex(""),
        });
        const hash = createHash("sha256");
        let bytes = 0;
        const family = requestAttempt >= 2 ? 4 : undefined;
        try {
          await new Promise<void>((resolve, reject) => {
            const req = https.request(
              {
                method: "GET",
                protocol: signed.parsed.protocol,
                host: signed.parsed.hostname,
                port: signed.parsed.port
                  ? Number(signed.parsed.port)
                  : undefined,
                path: signed.canonicalUri,
                headers: signed.headers,
                family,
              },
              (res) => {
                const statusCode = res.statusCode ?? 0;
                if (statusCode < 200 || statusCode >= 300) {
                  const chunks: Buffer[] = [];
                  res.on("data", (chunk) =>
                    chunks.push(
                      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
                    ),
                  );
                  res.on("end", () =>
                    reject(
                      createHttpStatusError(statusCode, Buffer.concat(chunks)),
                    ),
                  );
                  return;
                }
                res.on("data", (chunk) => {
                  const buffer = Buffer.isBuffer(chunk)
                    ? chunk
                    : Buffer.from(chunk);
                  hash.update(buffer);
                  bytes += buffer.length;
                });
                const output = createWriteStream(outputPath);
                output.on("error", reject);
                res.on("error", reject);
                pipeline(res, output).then(() => resolve(), reject);
              },
            );
            req.on("error", reject);
            req.end();
          });
          return { sha256: hash.digest("hex"), bytes };
        } catch (err) {
          if (
            requestAttempt === REQUEST_MAX_ATTEMPTS ||
            !isRetryableRequestError(err)
          ) {
            throw err;
          }
          const waitMs = REQUEST_RETRY_BASE_DELAY_MS * requestAttempt;
          await delay(waitMs);
        }
      }
      throw new Error(`unreachable request state for R2 GET ${key}`);
    },
  });
}

export async function putR2ObjectFromBuffer({
  auth,
  key,
  body,
  contentType,
  cacheControl,
  metadata,
}: {
  auth: R2ObjectStoreAuth;
  key: string;
  body: Buffer | string;
  contentType?: string;
  cacheControl?: string;
  metadata?: Record<string, string | number | boolean | undefined>;
}): Promise<void> {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const metadataHeaders: Record<string, string | number | undefined> = {};
  for (const [name, value] of Object.entries(metadata ?? {})) {
    if (value == null) continue;
    metadataHeaders[`x-amz-meta-${name.toLowerCase()}`] = `${value}`;
  }
  const response = await sendR2Request({
    auth,
    method: "PUT",
    key,
    payload: buffer,
    extraHeaders: {
      "content-type": contentType,
      "cache-control": cacheControl,
      "content-length": buffer.length,
      ...metadataHeaders,
    },
    label: `R2 PUT ${key}`,
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw createHttpStatusError(response.statusCode, response.body);
  }
}

export async function getR2ObjectBuffer({
  auth,
  key,
}: {
  auth: R2ObjectStoreAuth;
  key: string;
}): Promise<Buffer | undefined> {
  const response = await sendR2Request({
    auth,
    method: "GET",
    key,
    payloadSha256: sha256Hex(""),
    label: `R2 GET ${key}`,
  });
  if (response.statusCode === 404) {
    return undefined;
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw createHttpStatusError(response.statusCode, response.body);
  }
  return response.body;
}

/** Size and ETag of an object, or undefined if it does not exist. */
export async function headR2Object({
  auth,
  key,
}: {
  auth: R2ObjectStoreAuth;
  key: string;
}): Promise<{ size: number; etag?: string } | undefined> {
  const response = await sendR2Request({
    auth,
    method: "HEAD",
    key,
    payloadSha256: sha256Hex(""),
    label: `R2 HEAD ${key}`,
  });
  if (response.statusCode === 404) {
    return undefined;
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw createHttpStatusError(response.statusCode, response.body);
  }
  const size = Number(headerValue(response.headers["content-length"]));
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`R2 HEAD ${key} returned no valid content-length`);
  }
  return { size, etag: headerValue(response.headers.etag) };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

// A single CopyObject of a large object (the ~330 MB tools tarballs) can keep
// the connection silent until R2 finishes the copy, and it timed out
// (ETIMEDOUT) on every attempt in the r23 release. Larger objects are copied
// in parts (UploadPartCopy), so each request is short.
export const R2_COPY_PART_SIZE_BYTES = 64 * 1024 * 1024;

// R2's multipart contract: non-final parts of 5 MiB to 5 GiB, at most 10,000
// parts. (Mutable only so tests can copy tiny objects in parts.)
export const R2_COPY_LIMITS = {
  minPartSizeBytes: 5 * 1024 * 1024,
  maxPartSizeBytes: 5 * 1024 * 1024 * 1024,
  maxParts: 10_000,
};

/** The part size to use for `size` bytes; throws if no valid one exists. */
function copyPartSize(size: number, partSizeBytes: number): number {
  const { minPartSizeBytes, maxPartSizeBytes, maxParts } = R2_COPY_LIMITS;
  // Fewer, larger parts if the requested size would need too many.
  const partSize = Math.max(partSizeBytes, Math.ceil(size / maxParts));
  if (partSize < minPartSizeBytes || partSize > maxPartSizeBytes) {
    throw new Error(
      `R2 COPY: a ${size}-byte object cannot be copied in parts of ${partSize} bytes (allowed ${minPartSizeBytes}..${maxPartSizeBytes}, at most ${maxParts} parts)`,
    );
  }
  return partSize;
}

export async function copyR2Object({
  auth,
  sourceKey,
  destKey,
  partSizeBytes = R2_COPY_PART_SIZE_BYTES,
}: {
  auth: R2ObjectStoreAuth;
  sourceKey: string;
  destKey: string;
  partSizeBytes?: number;
}): Promise<void> {
  if (!Number.isSafeInteger(partSizeBytes) || partSizeBytes <= 0) {
    throw new Error(
      `R2 COPY: partSizeBytes must be a positive integer, not ${partSizeBytes}`,
    );
  }
  // Objects up to partSizeBytes take a single CopyObject, so it must not be
  // above what one part (and one CopyObject) may be.
  if (partSizeBytes > R2_COPY_LIMITS.maxPartSizeBytes) {
    throw new Error(
      `R2 COPY: partSizeBytes ${partSizeBytes} is above the maximum ${R2_COPY_LIMITS.maxPartSizeBytes}`,
    );
  }
  const source = await headR2Object({ auth, key: sourceKey });
  if (source == null) {
    throw new Error(`R2 COPY source does not exist: ${sourceKey}`);
  }
  if (source.size > partSizeBytes) {
    await copyR2ObjectInParts({
      auth,
      sourceKey,
      destKey,
      size: source.size,
      // validated before the upload begins
      partSizeBytes: copyPartSize(source.size, partSizeBytes),
    });
  } else {
    const response = await sendR2Request({
      auth,
      method: "PUT",
      key: destKey,
      payload: "",
      extraHeaders: {
        "x-amz-copy-source": canonicalizePath(auth.bucket, sourceKey),
        "content-length": 0,
      },
      label: `R2 COPY ${sourceKey} -> ${destKey}`,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw createHttpStatusError(response.statusCode, response.body);
    }
  }
  const dest = await headR2Object({ auth, key: destKey });
  if (dest?.size !== source.size) {
    throw new Error(
      `R2 COPY ${sourceKey} -> ${destKey}: destination size ${dest?.size} != source size ${source.size}`,
    );
  }
}

async function copyR2ObjectInParts({
  auth,
  sourceKey,
  destKey,
  size,
  partSizeBytes,
}: {
  auth: R2ObjectStoreAuth;
  sourceKey: string;
  destKey: string;
  size: number;
  partSizeBytes: number;
}): Promise<void> {
  const label = `R2 COPY (parts) ${sourceKey} -> ${destKey}`;
  const begin = await sendR2Request({
    auth,
    method: "POST",
    key: destKey,
    query: { uploads: "" },
    payload: "",
    extraHeaders: { "content-length": 0 },
    label: `${label}: begin`,
  });
  if (begin.statusCode < 200 || begin.statusCode >= 300) {
    throw createHttpStatusError(begin.statusCode, begin.body);
  }
  const uploadId = extractXmlTag(begin.body.toString("utf8"), "UploadId");
  if (!uploadId) {
    throw new Error(`${label}: the begin response has no UploadId`);
  }
  try {
    const parts: { partNumber: number; etag: string }[] = [];
    for (let start = 0; start < size; start += partSizeBytes) {
      const partNumber = parts.length + 1;
      const end = Math.min(start + partSizeBytes, size) - 1;
      const response = await sendR2Request({
        auth,
        method: "PUT",
        key: destKey,
        query: { partNumber, uploadId },
        payload: "",
        extraHeaders: {
          "x-amz-copy-source": canonicalizePath(auth.bucket, sourceKey),
          "x-amz-copy-source-range": `bytes=${start}-${end}`,
          "content-length": 0,
        },
        label: `${label}: part ${partNumber}`,
      });
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw createHttpStatusError(response.statusCode, response.body);
      }
      const etag = extractXmlTag(response.body.toString("utf8"), "ETag");
      const bare = etag?.replace(/^"+|"+$/g, "");
      // Checked so it can go into the completion XML as is.
      if (!bare || !/^[0-9a-fA-F-]+$/.test(bare)) {
        throw new Error(`${label}: part ${partNumber} returned no valid ETag`);
      }
      parts.push({ partNumber, etag: bare });
    }
    const xml = [
      "<CompleteMultipartUpload>",
      ...parts.map(
        ({ partNumber, etag }) =>
          `<Part><PartNumber>${partNumber}</PartNumber><ETag>"${etag}"</ETag></Part>`,
      ),
      "</CompleteMultipartUpload>",
    ].join("");
    const complete = await sendR2Request({
      auth,
      method: "POST",
      key: destKey,
      query: { uploadId },
      payload: xml,
      extraHeaders: {
        "content-type": "application/xml",
        "content-length": Buffer.byteLength(xml),
      },
      label: `${label}: complete`,
    });
    // S3 can report a failed completion as 200 with an <Error> body.
    if (
      complete.statusCode < 200 ||
      complete.statusCode >= 300 ||
      complete.body.toString("utf8").includes("<Error>")
    ) {
      throw createHttpStatusError(complete.statusCode, complete.body);
    }
  } catch (err) {
    await sendR2Request({
      auth,
      method: "DELETE",
      key: destKey,
      query: { uploadId },
      payload: "",
      label: `${label}: abort`,
    }).catch(() => undefined);
    throw err;
  }
}

function decodeXmlEntity(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXmlEntity(match[1]) : null;
}

function extractXmlTags(xml: string, tag: string): string[] {
  const matches = xml.matchAll(
    new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"),
  );
  const values: string[] = [];
  for (const match of matches) {
    if (match[1] != null) {
      values.push(decodeXmlEntity(match[1]));
    }
  }
  return values;
}

/**
 * Object keys under prefix, in key order. With limit, at most that many: the
 * listing stops there instead of reading every page.
 */
export async function listR2ObjectKeys({
  auth,
  prefix,
  limit,
}: {
  auth: R2ObjectStoreAuth;
  prefix?: string;
  limit?: number;
}): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  while (true) {
    const remaining = limit == null ? undefined : limit - keys.length;
    if (remaining != null && remaining <= 0) return keys;
    const response = await sendR2Request({
      auth,
      method: "GET",
      key: "",
      query: {
        "list-type": "2",
        "encoding-type": "url",
        ...(prefix ? { prefix } : {}),
        ...(remaining != null
          ? { "max-keys": `${Math.min(1000, remaining)}` }
          : {}),
        ...(continuationToken
          ? { "continuation-token": continuationToken }
          : {}),
      },
      payloadSha256: sha256Hex(""),
      label: `R2 LIST ${prefix ?? ""}`,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw createHttpStatusError(response.statusCode, response.body);
    }
    const xml = response.body.toString("utf8");
    keys.push(
      ...extractXmlTags(xml, "Key")
        .map((key) => decodeURIComponent(key))
        .slice(0, remaining),
    );
    const isTruncated = extractXmlTag(xml, "IsTruncated") === "true";
    if (!isTruncated) {
      return keys;
    }
    continuationToken =
      extractXmlTag(xml, "NextContinuationToken") ?? undefined;
    if (!continuationToken) {
      throw new Error("R2 object list truncated without continuation token");
    }
  }
}

export type R2ObjectListEntry = {
  key: string;
  size: number;
  lastModified?: string;
  etag?: string;
  storageClass?: string;
};

function extractR2ObjectListEntries(xml: string): R2ObjectListEntry[] {
  const entries: R2ObjectListEntry[] = [];
  const matches = xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g);
  for (const match of matches) {
    const scope = match[1] ?? "";
    const rawKey = extractXmlTag(scope, "Key");
    if (!rawKey) continue;
    const size = Number(extractXmlTag(scope, "Size") ?? 0);
    entries.push({
      key: decodeURIComponent(rawKey),
      size: Number.isFinite(size) && size > 0 ? size : 0,
      lastModified: extractXmlTag(scope, "LastModified") ?? undefined,
      etag: extractXmlTag(scope, "ETag") ?? undefined,
      storageClass: extractXmlTag(scope, "StorageClass") ?? undefined,
    });
  }
  return entries;
}

/** One page of a listing, checked to be complete and well formed, by a
 * strict reading of its structure: one ListBucketResult holding only simple
 * fields (each at most once; IsTruncated exactly once, true or false;
 * KeyCount, when given, equal to the entries) and Contents entries (each
 * holding only simple fields, each at most once, Key and Size exactly once,
 * and optionally an Owner of simple fields; a key inside the prefix, not
 * repeated on the page, and an integer size). Anything else throws: a page
 * cut short, garbled or padded must never read as fewer, smaller or more
 * objects than it lists. */
/** An entry's own fields: never outside a Contents entry. */
const ENTRY_ONLY = new Set(["Key", "Size"]);

export function parseR2ListPageStrict(
  xml: string,
  prefix?: string,
): {
  entries: R2ObjectListEntry[];
  isTruncated: boolean;
  nextToken?: string;
} {
  const bad = (why: string): never => {
    throw new Error(`R2 object list: an incomplete or malformed page (${why})`);
  };
  const body = xml.trim().replace(/^<\?xml[^>]*\?>\s*/, "");
  // tokens: tags (name, closing, self-closing) and text
  type Token =
    | { tag: string; close: boolean; empty: boolean }
    | { text: string };
  const tokens: Token[] = [];
  const re = /<(\/?)([A-Za-z][A-Za-z0-9]*)(?:\s[^<>]*?)?(\/?)>|([^<]+)|(<)/gy;
  let m: RegExpExecArray | null;
  while (re.lastIndex < body.length && (m = re.exec(body))) {
    if (m[5]) bad("a stray <");
    if (m[4] != null) tokens.push({ text: m[4] });
    else tokens.push({ tag: m[2], close: m[1] === "/", empty: m[3] === "/" });
  }
  let pos = 0;
  const next = () => tokens[pos++];
  const isTag = (t: Token | undefined): t is Extract<Token, { tag: string }> =>
    t != null && "tag" in t;
  const blank = (t: Token | undefined) =>
    t != null && "text" in t && !t.text.trim();
  const skipBlank = () => {
    while (blank(tokens[pos])) pos++;
  };
  /** a simple field, its opening tag already read: its text */
  const simple = (name: string, open: { empty: boolean }): string => {
    if (open.empty) return "";
    let text = "";
    const t = tokens[pos];
    if (t != null && "text" in t) {
      text = t.text;
      pos++;
    }
    const c = next();
    if (!isTag(c) || !c.close || c.tag !== name) bad(`${name} not closed`);
    return decodeXmlEntity(text);
  };
  skipBlank();
  const root = next();
  if (
    !isTag(root) ||
    root.close ||
    root.empty ||
    root.tag !== "ListBucketResult"
  ) {
    bad("no ListBucketResult");
  }
  const top = new Map<string, string>();
  const entries: R2ObjectListEntry[] = [];
  const keys = new Set<string>();
  for (;;) {
    skipBlank();
    const t = next();
    if (!isTag(t)) bad("not closed");
    const tag = t as Extract<Token, { tag: string }>;
    if (tag.close) {
      if (tag.tag !== "ListBucketResult") bad(`a stray </${tag.tag}>`);
      break;
    }
    if (tag.tag !== "Contents") {
      if (tag.tag === "ListBucketResult" || tag.tag === "CommonPrefixes") {
        bad(`an unexpected ${tag.tag}`);
      }
      // (an entry's own fields outside an entry: a lost Contents wrapper)
      if (ENTRY_ONLY.has(tag.tag)) bad(`a misplaced ${tag.tag}`);
      if (top.has(tag.tag)) bad(`${tag.tag} more than once`);
      top.set(tag.tag, simple(tag.tag, tag));
      continue;
    }
    if (tag.empty) bad("an empty Contents");
    const fields = new Map<string, string>();
    for (;;) {
      skipBlank();
      const f = next();
      if (!isTag(f)) bad("an unclosed entry");
      const field = f as Extract<Token, { tag: string }>;
      if (field.close) {
        if (field.tag !== "Contents") bad(`a stray </${field.tag}>`);
        break;
      }
      // (an object may list several checksum algorithms: kept, not read)
      if (field.tag === "ChecksumAlgorithm") {
        simple(field.tag, field);
        continue;
      }
      if (fields.has(field.tag)) bad(`${field.tag} more than once in an entry`);
      if (field.tag === "Owner" && !field.empty) {
        // (simple fields only)
        for (;;) {
          skipBlank();
          const o = next();
          if (!isTag(o)) bad("an unclosed Owner");
          const of = o as Extract<Token, { tag: string }>;
          if (of.close) {
            if (of.tag !== "Owner") bad(`a stray </${of.tag}>`);
            break;
          }
          if (ENTRY_ONLY.has(of.tag)) bad(`a misplaced ${of.tag}`);
          simple(of.tag, of);
        }
        fields.set("Owner", "");
        continue;
      }
      if (field.tag === "Contents") bad("an unclosed entry");
      fields.set(field.tag, simple(field.tag, field));
    }
    const rawKey = fields.get("Key");
    if (!rawKey) bad("an entry without a key");
    let key = "";
    try {
      key = decodeURIComponent(rawKey!);
    } catch {
      bad("a key that doesn't decode");
    }
    if (prefix && !key.startsWith(prefix)) bad("a key outside the prefix");
    if (keys.has(key)) bad("a key listed twice");
    keys.add(key);
    const rawSize = fields.get("Size");
    const size = Number(rawSize);
    if (
      rawSize == null ||
      !/^\d+$/.test(rawSize) ||
      !Number.isSafeInteger(size)
    ) {
      bad("an invalid size");
    }
    entries.push({
      key,
      size,
      lastModified: fields.get("LastModified"),
      etag: fields.get("ETag"),
      storageClass: fields.get("StorageClass"),
    });
  }
  skipBlank();
  if (pos !== tokens.length) bad("not closed");
  const truncated = top.get("IsTruncated");
  if (truncated !== "true" && truncated !== "false") bad("IsTruncated");
  const keyCount = top.get("KeyCount");
  if (
    keyCount != null &&
    (!/^\d+$/.test(keyCount) || Number(keyCount) !== entries.length)
  ) {
    bad("KeyCount doesn't match");
  }
  const isTruncated = truncated === "true";
  const nextToken = top.get("NextContinuationToken") || undefined;
  if (isTruncated && !nextToken) bad("truncated without a continuation token");
  return { entries, isTruncated, nextToken };
}

export async function scanR2Objects({
  auth,
  prefix,
  onPage,
  signal,
  strict = false,
}: {
  auth: R2ObjectStoreAuth;
  prefix?: string;
  onPage: (entries: R2ObjectListEntry[]) => void | Promise<void>;
  /** cancels the listing, also in the middle of a page */
  signal?: AbortSignal;
  /** every page must be complete and well formed (parseR2ListPageStrict),
   * or the listing throws: for figures that are billed */
  strict?: boolean;
}): Promise<{ objectCount: number; totalSize: number }> {
  let objectCount = 0;
  let totalSize = 0;
  let continuationToken: string | undefined;
  const seen = strict ? new Set<string>() : undefined;
  while (true) {
    throwIfAborted(signal);
    const response = await sendR2Request({
      signal,
      auth,
      method: "GET",
      key: "",
      query: {
        "list-type": "2",
        "encoding-type": "url",
        ...(prefix ? { prefix } : {}),
        ...(continuationToken
          ? { "continuation-token": continuationToken }
          : {}),
      },
      payloadSha256: sha256Hex(""),
      label: `R2 LIST ${prefix ?? ""}`,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw createHttpStatusError(response.statusCode, response.body);
    }
    const xml = response.body.toString("utf8");
    const page = strict
      ? parseR2ListPageStrict(xml, prefix)
      : {
          entries: extractR2ObjectListEntries(xml),
          isTruncated: extractXmlTag(xml, "IsTruncated") === "true",
          nextToken: extractXmlTag(xml, "NextContinuationToken") ?? undefined,
        };
    const { entries } = page;
    if (seen) {
      // (a key on two pages would be counted twice)
      for (const { key } of entries) {
        if (seen.has(key)) {
          throw new Error(
            "R2 object list: an incomplete or malformed page (a key listed twice)",
          );
        }
        seen.add(key);
      }
    }
    objectCount += entries.length;
    totalSize += entries.reduce((sum, entry) => sum + entry.size, 0);
    await onPage(entries);
    if (!page.isTruncated) {
      return { objectCount, totalSize };
    }
    continuationToken = page.nextToken;
    if (!continuationToken) {
      throw new Error("R2 object list truncated without continuation token");
    }
  }
}

export async function deleteR2Object({
  auth,
  key,
  acceptMissing = true,
}: {
  auth: R2ObjectStoreAuth;
  key: string;
  acceptMissing?: boolean;
}): Promise<void> {
  const response = await sendR2Request({
    auth,
    method: "DELETE",
    key,
    payloadSha256: sha256Hex(""),
    label: `R2 DELETE ${key}`,
  });
  if (
    response.statusCode === 204 ||
    response.statusCode === 200 ||
    response.statusCode === 202 ||
    (acceptMissing && response.statusCode === 404)
  ) {
    return;
  }
  throw createHttpStatusError(response.statusCode, response.body);
}

export async function deleteR2ObjectsConcurrently({
  auth,
  keys,
  concurrency,
  acceptMissing = true,
  onDeleted,
}: {
  auth: R2ObjectStoreAuth;
  keys: string[];
  concurrency: number;
  acceptMissing?: boolean;
  onDeleted?: (key: string) => void | Promise<void>;
}): Promise<void> {
  let next = 0;
  const workerCount = Math.min(Math.max(1, concurrency), keys.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = next++;
      const key = keys[index];
      if (!key) return;
      await deleteR2Object({ auth, key, acceptMissing });
      await onDeleted?.(key);
    }
  });
  await Promise.all(workers);
}

function parseBucketNamesFromListBucketsXml(xml: string): string[] {
  const scope = /<Buckets>([\s\S]*?)<\/Buckets>/i.exec(xml)?.[1] ?? xml;
  const names: string[] = [];
  const re = /<Name>([^<]+)<\/Name>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(scope)) != null) {
    const name = `${match[1] ?? ""}`.trim();
    if (name) names.push(name);
  }
  return [...new Set(names)];
}

export async function listR2BucketsViaS3({
  endpoint,
  accessKey,
  secretKey,
  region = "auto",
}: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  region?: string;
}): Promise<string[]> {
  const response = await sendR2Request({
    auth: {
      endpoint,
      accessKey,
      secretKey,
      bucket: "",
      region,
    },
    method: "GET",
    bucketInPath: false,
    payloadSha256: sha256Hex(""),
    label: "R2 LIST BUCKETS",
  });
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw createHttpStatusError(response.statusCode, response.body);
  }
  return parseBucketNamesFromListBucketsXml(response.body.toString("utf8"));
}
