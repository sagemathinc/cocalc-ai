import { readFile } from "./read";
import { fsClient, fsSubject } from "./fs";
import { once } from "events";
import { getLogger } from "@cocalc/conat/logger";
import { type Client as ConatClient } from "@cocalc/conat/core/client";
import {
  isPassiveInlineType,
  projectFileResponseName,
} from "./file-response-type";
import { isTemporaryDownloadArchivePath } from "./download-archive";
import { readIdleWait } from "./read-flow";

const DANGEROUS_CONTENT_TYPE = new Set(["image/svg+xml" /*, "text/html"*/]);
export const DOWNLOAD_ERROR_HEADER = "X-CoCalc-Download-Error";

const logger = getLogger("conat:file-download");
export const PROJECT_HOST_FILE_DOWNLOAD_READ_SERVICE = ":project-host";

// assumes request has already been authenticated!
function parseDownloadUrl(url: string): { project_id: string; path: string } {
  const filesMarker = "/files/";
  const i = url.indexOf(filesMarker);
  if (i === -1) {
    throw new Error(`invalid project file download URL: ${url}`);
  }
  const prefix = url.slice(0, i);
  const parts = prefix.split("/").filter(Boolean);
  const project_id =
    parts[0] === "projects" && parts[1] != null ? parts[1] : parts[0];
  if (!project_id) {
    throw new Error(`invalid project id in file download URL: ${url}`);
  }
  let j = url.lastIndexOf("?");
  if (j == -1) {
    j = url.length;
  }
  const decodedPath = decodeURIComponent(url.slice(i + filesMarker.length, j));
  if (decodedPath == "" || decodedPath == "/") {
    return { project_id, path: "/" };
  }
  // Frontend routes encode absolute paths as ".../files/<path-without-leading-slash>".
  // Re-add the leading slash so backend file APIs do not interpret it relative to cwd.
  return {
    project_id,
    path: decodedPath.startsWith("/") ? decodedPath : `/${decodedPath}`,
  };
}

function getDownloadQueryOptions(url: string): {
  explicitDownload: boolean;
  deleteAfterDownload: boolean;
} {
  try {
    const parsed = new URL(url, "http://127.0.0.1");
    return {
      explicitDownload: parsed.searchParams.has("download"),
      deleteAfterDownload:
        parsed.searchParams.get("deleteAfterDownload") == "1",
    };
  } catch {
    return { explicitDownload: false, deleteAfterDownload: false };
  }
}

// A weak validator: the same size and modification time mean the same file
// for caching purposes.
export function fileETag({
  size,
  mtime,
}: {
  size: number;
  mtime: Date;
}): string {
  return `W/"${size.toString(36)}-${mtime.valueOf().toString(36)}"`;
}

// RFC 9110 §13.1.5: a range is served only if If-Range still matches;
// otherwise the whole file is sent, so a cached partial copy is never
// completed with bytes of a newer version.  Entity tags need a strong match,
// which our weak ones never are; a date must equal Last-Modified exactly,
// and only counts if that date is strong (§8.8.2.2: at least a second old,
// so the file can't have changed again within the same second).
export function ifRangeMatches({
  headers,
  mtime,
  now = Date.now(),
}: {
  headers?: Record<string, unknown>;
  mtime?: unknown;
  now?: number;
}): boolean {
  const ifRange = headers?.["if-range"];
  if (typeof ifRange !== "string") return true;
  const value = ifRange.trim();
  if (value.startsWith('"') || value.startsWith("W/")) return false;
  return (
    mtime instanceof Date &&
    Number.isFinite(mtime.valueOf()) &&
    mtime.valueOf() <= now - 1000 &&
    value === mtime.toUTCString()
  );
}

// RFC 9110: If-None-Match (weak comparison) wins; otherwise
// If-Modified-Since, at the one-second resolution of HTTP dates.
export function isNotModified({
  headers,
  etag,
  mtime,
}: {
  headers?: Record<string, unknown>;
  etag: string;
  mtime: Date;
}): boolean {
  const inm = headers?.["if-none-match"];
  if (typeof inm === "string") {
    const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
    return inm
      .split(",")
      .some((tag) => tag.trim() === "*" || opaque(tag) === opaque(etag));
  }
  const ims = headers?.["if-modified-since"];
  if (typeof ims === "string") {
    const since = Date.parse(ims);
    return (
      Number.isFinite(since) &&
      Math.floor(mtime.valueOf() / 1000) * 1000 <= since
    );
  }
  return false;
}

function encodeDownloadErrorHeader(message: string): string {
  return encodeURIComponent(message);
}

function isMissingFileError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function parseByteRange(
  value: unknown,
  size: number,
): { start: number; end: number } | "unsatisfiable" | undefined {
  if (typeof value !== "string") return;
  const match = value.match(/^bytes=(\d*)-(\d*)$/i);
  if (match == null) return "unsatisfiable";
  const [, fromText, toText] = match;
  if (!fromText && !toText) return "unsatisfiable";
  if (size <= 0) return "unsatisfiable";

  if (!fromText) {
    const suffixLength = Number(toText);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return "unsatisfiable";
    }
    return {
      start: Math.max(0, size - suffixLength),
      end: size - 1,
    };
  }

  const start = Number(fromText);
  const requestedEnd = toText ? Number(toText) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    requestedEnd < start ||
    start >= size
  ) {
    return "unsatisfiable";
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}

async function cleanupTemporaryDownloadArchive({
  client,
  project_id,
  path,
}: {
  client: ConatClient;
  project_id: string;
  path: string;
}) {
  try {
    await fsClient({
      client,
      subject: fsSubject({ project_id }),
    }).rm(path, { force: true });
  } catch (err) {
    logger.debug("ERROR removing temporary download archive", {
      project_id,
      path,
      err: `${err}`,
    });
  }
}

export async function handleFileDownload({
  req,
  res,
  url,
  allowUnsafe,
  client,
  beforeExplicitDownload,
  onExplicitDownloadComplete,
  readServiceName,
  statSubject,
  account_id,
  conditional,
  nonPassive,
  // Idle timeout, not a limit on the duration of a progressing download.
  maxWait = 1000 * 60 * 60,
}: {
  req;
  res;
  url?: string;
  allowUnsafe?: boolean;
  client?: ConatClient;
  beforeExplicitDownload?: (opts: {
    project_id: string;
    path: string;
    request_path: string;
  }) => Promise<{ allowed: true } | { allowed: false; message: string }>;
  onExplicitDownloadComplete?: (opts: {
    project_id: string;
    path: string;
    request_path: string;
    bytes: number;
    partial: boolean;
  }) => Promise<void>;
  readServiceName?: string;
  statSubject?: string;
  // Authenticated by the caller, never taken from HTTP parameters/headers.
  account_id?: string;
  maxWait?: number;
  // Let browsers keep a private copy and revalidate it (ETag, 304), so an
  // unchanged image isn't downloaded again on every page reload.  Explicit
  // downloads are never cached.
  conditional?: boolean;
  // Files that aren't passive (isPassiveInlineType: HTML, SVG, XML, unknown)
  // on an origin that carries the user's session: "sandbox" serves them in an
  // opaque origin (CSP sandbox), "attachment" also makes them downloads.
  nonPassive?: "sandbox" | "attachment";
}) {
  url ??= req.url;
  logger.debug("downloading file from project to browser", url);
  if (!url) {
    res.statusCode = 500;
    res.end("Invalid URL");
    return;
  }
  const { project_id, path } = parseDownloadUrl(url);
  logger.debug("conat: get file", { project_id, path, url });
  const { explicitDownload, deleteAfterDownload } =
    getDownloadQueryOptions(url);
  const { fileName, contentType } = projectFileResponseName({ path, url });
  const passive = isPassiveInlineType(contentType);
  if (nonPassive != null) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!passive) {
      res.setHeader(
        "Content-Security-Policy",
        "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
      );
    }
  }
  const cleanupClient =
    req.method !== "HEAD" &&
    explicitDownload &&
    deleteAfterDownload &&
    client != null &&
    isTemporaryDownloadArchivePath(path)
      ? client
      : undefined;
  if (
    explicitDownload ||
    (nonPassive === "attachment" && !passive) ||
    (!allowUnsafe && !!contentType && DANGEROUS_CONTENT_TYPE.has(contentType))
  ) {
    const fileNameEncoded = encodeURIComponent(fileName)
      .replace(/['()]/g, escape)
      .replace(/\*/g, "%2A");
    res.setHeader(
      "Content-disposition",
      `attachment; filename*=UTF-8''${fileNameEncoded}`,
    );
  }
  // mime.lookup gives false for a name without a known extension: never
  // send that as the header's value.
  res.setHeader("Content-type", contentType || "application/octet-stream");
  if (explicitDownload) {
    res.setHeader("Cache-Control", "private, no-store");
  }

  if (explicitDownload && beforeExplicitDownload) {
    const allowed = await beforeExplicitDownload({
      project_id,
      path,
      request_path: url,
    });
    if (!allowed.allowed) {
      res.statusCode = 429;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader(
        DOWNLOAD_ERROR_HEADER,
        encodeDownloadErrorHeader(allowed.message),
      );
      res.end(allowed.message);
      if (cleanupClient) {
        await cleanupTemporaryDownloadArchive({
          client: cleanupClient,
          project_id,
          path,
        });
      }
      return;
    }
  }

  const revalidate = conditional === true && !explicitDownload;
  let range: { start: number; end: number } | undefined;
  if (
    client != null &&
    (req.method === "HEAD" ||
      typeof req.headers?.range === "string" ||
      revalidate)
  ) {
    try {
      const stat = await fsClient({
        client,
        subject: statSubject ?? fsSubject({ project_id }),
      }).stat(path);
      if (typeof stat.size === "number" && Number.isSafeInteger(stat.size)) {
        res.setHeader("Accept-Ranges", "bytes");
        const parsedRange = parseByteRange(
          revalidate &&
            !ifRangeMatches({ headers: req.headers, mtime: stat.mtime })
            ? undefined
            : req.headers?.range,
          stat.size,
        );
        if (parsedRange === "unsatisfiable") {
          res.statusCode = 416;
          res.setHeader("Content-Range", `bytes */${stat.size}`);
          res.end();
          return;
        }
        range = parsedRange;
        if (range != null) {
          res.statusCode = 206;
          res.setHeader(
            "Content-Range",
            `bytes ${range.start}-${range.end}/${stat.size}`,
          );
          res.setHeader("Content-Length", range.end - range.start + 1);
        } else {
          res.setHeader("Content-Length", stat.size);
        }
      }
      const mtime =
        stat.mtime instanceof Date && Number.isFinite(stat.mtime.valueOf())
          ? stat.mtime
          : undefined;
      if (mtime != null) {
        res.setHeader("Last-Modified", mtime.toUTCString());
      }
      if (revalidate && mtime != null && Number.isSafeInteger(stat.size)) {
        const etag = fileETag({ size: stat.size, mtime });
        res.setHeader("ETag", etag);
        res.setHeader("Cache-Control", "private, no-cache");
        if (
          range == null &&
          isNotModified({ headers: req.headers, etag, mtime })
        ) {
          res.statusCode = 304;
          res.removeHeader?.("Content-Length");
          res.end();
          return;
        }
      }
      if (req.method === "HEAD") {
        res.statusCode ??= 200;
        res.end();
        return;
      }
    } catch (err: any) {
      logger.debug("ERROR statting file for HEAD download", {
        project_id,
        path,
        err: `${err}`,
      });
      res.statusCode = isMissingFileError(err) ? 404 : 500;
      res.end(
        isMissingFileError(err) ? "File not found." : "Error reading file.",
      );
      return;
    }
  }

  let bytesWritten = 0;
  let partial = false;
  let streamCompleted = false;
  const controller = new AbortController();
  const abort = () => controller.abort(Error("download connection closed"));
  // req.close also fires for a completely received, healthy GET. Only an
  // aborted request or a closed response cancels the outbound file stream.
  req.on?.("aborted", abort);
  res.on("close", abort);
  res.on("error", abort);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const progress = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(Error("download timed out")),
      readIdleWait(maxWait),
    );
    timer.unref?.();
  };
  progress();
  if (req.aborted || res.destroyed || res.writableEnded) abort();
  try {
    controller.signal.throwIfAborted();
    for await (const chunk of await readFile({
      client,
      project_id,
      path,
      name: readServiceName,
      maxWait,
      signal: controller.signal,
      ...(account_id ? { account_id } : {}),
      ...(range != null ? range : {}),
    })) {
      if (res.writableEnded || res.destroyed) {
        partial = true;
        break;
      }
      if (Buffer.isBuffer(chunk)) {
        bytesWritten += chunk.length;
      } else {
        bytesWritten += Buffer.byteLength(chunk);
      }
      if (!res.write(chunk)) {
        // close does not imply drain. Cancellation must interrupt this wait
        // and the upstream subscription even while the generator is yielded.
        await once(res, "drain", { signal: controller.signal });
      }
      if (chunk.length > 0) progress();
    }
    streamCompleted = !partial && !res.destroyed;
    if (cleanupClient && streamCompleted) {
      // A browser may cancel the iframe navigation and retry it in the download
      // manager. Keep the archive until this response actually finishes so the
      // retry does not race an unconditional cleanup.
      res.once("finish", async () => {
        await cleanupTemporaryDownloadArchive({
          client: cleanupClient,
          project_id,
          path,
        });
      });
    }
    res.end();
  } catch (err) {
    partial = true;
    logger.debug("ERROR streaming file", { project_id, path }, err);
    if (res.destroyed) {
      // The browser is gone; writing an error body cannot repair the download.
    } else if (!res.headersSent && bytesWritten === 0) {
      const missing = isMissingFileError(err);
      res.statusCode = missing ? 404 : 500;
      res.end(missing ? "File not found." : "Error reading file.");
    } else {
      // Data sent, forcibly kill the connection
      res.destroy(err);
    }
  } finally {
    clearTimeout(timer);
    req.off?.("aborted", abort);
    res.off?.("close", abort);
    res.off?.("error", abort);
    controller.abort(Error("download finished"));
    if (explicitDownload && onExplicitDownloadComplete && bytesWritten > 0) {
      try {
        await onExplicitDownloadComplete({
          project_id,
          path,
          request_path: url,
          bytes: bytesWritten,
          partial: partial || !streamCompleted,
        });
      } catch (err) {
        logger.warn("ERROR recording download egress", {
          project_id,
          err: `${err}`,
        });
      }
    }
  }
}
