import {
  setStaticFontCorsHeaders,
  setStaticScriptCorpHeaders,
  setWidgetHostHeaders,
  WIDGET_HOST_FILENAME,
} from "@cocalc/util/jupyter/widget-host";
import express, {
  type Application,
  type Request,
  type Response,
} from "express";
import { path as STATIC_PATH } from "@cocalc/static";
import { path as ASSET_PATH } from "@cocalc/assets";
import getPort from "@cocalc/backend/get-port";
import {
  createServer as httpCreateServer,
  type Server as HTTPServer,
} from "http";
import {
  createServer as httpsCreateServer,
  type Server as HTTPSServer,
} from "https";
import getLogger from "@cocalc/backend/logger";
import port0 from "@cocalc/backend/port";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { project_id } from "@cocalc/project/data";
import { handleFileDownload } from "@cocalc/conat/files/file-download";
import { basename, join } from "node:path";
import initBlobUpload from "./hub/blobs/upload";
import initBlobDownload from "./hub/blobs/download";
import initUpload from "./hub/upload";
import { account_id } from "@cocalc/backend/data";
import {
  FALLBACK_PROJECT_UUID,
  FALLBACK_ACCOUNT_UUID,
} from "@cocalc/util/misc";
import fs from "node:fs";
import { initAuth } from "./auth-token";
import { getCustomizePayload } from "./hub/settings";
import { getOrCreateSelfSigned } from "./tls";
import { attachProxyServer } from "@cocalc/project/servers/proxy/proxy";
import {
  assertLocalBindOrInsecure,
  isLoopbackHost,
} from "@cocalc/backend/network/policy";
import { maybeHandleLiteStaticAppRequest } from "./static-apps";
import { isApiV2Enabled, loadHttpApi } from "./api-v2";
import {
  authorizeLiteSiteSettings,
  configureLiteSiteSettingsFreshAuth,
} from "./site-settings-fresh-auth";
import { trimSlashes } from "@cocalc/util/linear-text";
import { plusUpdateStatus } from "./plus-update-status";

const logger = getLogger("lite:static");

// why documents can't be stored: shown by each page that is opened
let persistProblem: string | undefined;
export function setPersistProblem(problem: string): void {
  persistProblem = problem;
}

type AnyServer = HTTPServer | HTTPSServer;

export async function initHttpServer({ AUTH_TOKEN }): Promise<{
  httpServer: ReturnType<typeof httpCreateServer>;
  app: Application;
  port: number;
  isHttps: boolean;
  hostname: string;
}> {
  const app = express();

  const requestedPort =
    Number.isFinite(port0) && port0 > 0 ? port0 : await getPort();
  const hostEnv = process.env.HOST ?? "localhost";
  const { isHttps, hostname } = sanitizeHost(hostEnv);
  assertLocalBindOrInsecure({
    bindHost: hostname,
    serviceName: "lite http listener",
  });
  let httpServer: AnyServer;
  let actualPort = requestedPort;

  if (isHttps) {
    const { key, cert, keyPath, certPath } = getOrCreateSelfSigned(hostname);
    httpServer = httpsCreateServer({ key, cert }, app);
    httpServer.on("error", (err: any) => {
      logger.error(
        "*".repeat(60) +
          `\nWARNING -- hub https server error: ${err.stack || err}\n` +
          "*".repeat(60),
      );
      if (err?.code === "EADDRINUSE" || err?.code === "EACCES") {
        console.log(err);
        process.exit(1);
      }
    });

    httpServer.listen(requestedPort, hostname);
    await once(httpServer, "listening");

    const addr = httpServer.address();
    if (addr && typeof addr === "object" && addr.port) {
      actualPort = addr.port;
    }
    showURL({ url: `https://${hostname}:${actualPort}`, AUTH_TOKEN });
    console.log(`TLS: key=${keyPath}\n     cert=${certPath}`);
  } else {
    httpServer = httpCreateServer(app);
    httpServer.on("error", (err: any) => {
      logger.error(
        "*".repeat(60) +
          `\nWARNING -- hub http server error: ${err.stack || err}\n` +
          "*".repeat(60),
      );
      if (err?.code === "EADDRINUSE" || err?.code === "EACCES") {
        console.log(err);
        process.exit(1);
      }
    });

    httpServer.listen(requestedPort, hostname);
    await once(httpServer, "listening");
    const addr = httpServer.address();
    if (addr && typeof addr === "object" && addr.port) {
      actualPort = addr.port;
    }
    showURL({ url: `http://${hostname}:${actualPort}`, AUTH_TOKEN });
  }

  const info: any = {};
  if (project_id != FALLBACK_PROJECT_UUID) {
    info.project_id = project_id;
  }
  if (account_id != FALLBACK_ACCOUNT_UUID) {
    info.account_id = account_id;
  }
  if (Object.keys(info).length > 0) {
    console.log(JSON.stringify(info, undefined, 2));
  }
  console.log("\n" + "*".repeat(60));
  initProjectProxyWebsocket({ httpServer });
  return { httpServer, app, port: actualPort, isHttps, hostname };
}

export async function initApp({
  app,
  conatClient,
  AUTH_TOKEN,
  isHttps,
  hostname = "",
}) {
  initAuth({ app, AUTH_TOKEN, isHttps });
  configureLiteSiteSettingsFreshAuth(AUTH_TOKEN, {
    allow_tokenless_local: !AUTH_TOKEN && isLoopbackHost(hostname),
  });
  app.post(
    "/api/v2/auth/lite-site-settings-authorize",
    express.json({ limit: "4kb", strict: true }),
    (req, res) => {
      try {
        res.json(
          authorizeLiteSiteSettings({
            access_token: req.body?.access_token,
            account_id,
            browser_id: req.body?.browser_id,
          }),
        );
      } catch (err) {
        res.status(403).json({ error: `${err}`.replace(/^Error:\s*/, "") });
      }
    },
  );
  let apiV2Router;
  if (isApiV2Enabled()) {
    const httpApi = await loadHttpApi();
    if (httpApi == null) {
      logger.error(
        "the v2 API is enabled, but this build doesn't include @cocalc/http-api; serving only the built-in local account",
      );
    } else {
      apiV2Router = httpApi.createApiV2Router({
        browserCors: "request-origin",
      });
    }
  }
  if (apiV2Router != null) {
    app.use("/api/v2", apiV2Router);
  } else {
    // Lite/Plus has one built-in local account and does not need the control
    // plane auth API. Answer the frontend bootstrap probe directly so startup
    // does not generate retries and expected 404 errors.
    app.post("/api/v2/auth/bootstrap", (_req, res) => {
      res.json({ signed_in: true, account_id });
    });
  }

  let pathToStaticAssets;
  if (fs.existsSync(join(STATIC_PATH, "app.html"))) {
    pathToStaticAssets = STATIC_PATH;
  } else {
    pathToStaticAssets = join(__dirname, "..", "static");
  }
  if (!fs.existsSync(join(pathToStaticAssets, "app.html"))) {
    throw Error("unable to find static assets");
  }

  // Ensure we are in a secure, cross-origin isolated context (COOP/COEP).
  // This will break Any cross-origin <script>, <img>, <iframe>, WASM, etc.
  // that is not served properly.
  app.use((_req, res, next) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    next();
  });

  app.use(
    "/static",
    express.static(pathToStaticAssets, {
      setHeaders: (res, path) => {
        if (basename(path) === WIDGET_HOST_FILENAME) setWidgetHostHeaders(res);
        setStaticFontCorsHeaders(res, path);
        // the widget frame's script, under the COEP above
        setStaticScriptCorpHeaders(res, path);
      },
    }),
  );

  app.use(
    "/webapp/favicon.ico",
    express.static(join(ASSET_PATH, "favicon.ico")),
  );
  app.use(
    "/webapp/serviceWorker.js",
    express.static(join(ASSET_PATH, "serviceWorker.js")),
  );
  const publicAssetsPath = resolvePublicAssetsPath();
  if (publicAssetsPath) {
    app.use("/public", express.static(publicAssetsPath));
  } else {
    logger.warn("public assets not found");
  }

  // CoCalc Plus: is a newer release installed (it applies on restart)?
  app.get("/plus/update-status", async (_, res) => {
    res.json(await plusUpdateStatus());
  });

  app.get("/customize", async (_, res) => {
    const payload = await getCustomizePayload();
    payload.configuration.project_id = project_id;
    payload.configuration.account_id = account_id;
    if (persistProblem != null) {
      payload.configuration.lite_persist_problem = persistProblem;
    }
    res.json(payload);
  });

  // file download
  const handleProjectFileDownload = async (req: Request, res: Response) => {
    await handleFileDownload({ req, res, client: conatClient, account_id });
  };
  app.get(`/${project_id}/files/*path`, handleProjectFileDownload);
  app.head(`/${project_id}/files/*path`, handleProjectFileDownload);

  initBlobUpload(app, conatClient);
  initBlobDownload(app, conatClient);
  initUpload(app);

  app.use(async (req, res, next) => {
    if (await maybeHandleLiteStaticAppRequest({ req, res })) {
      return;
    }
    next();
  });

  initProjectProxyHttp({ app });

  app.get(/.*/, (req, res) => {
    if (req.url.endsWith("__webpack_hmr")) return;
    logger.debug("redirecting", req.url);
    const rawUrl = req.originalUrl || req.url || "";
    const target = mapLiteTarget(rawUrl);
    const redirectBase = toPrefixRelative(rawUrl, "static/app.html");
    if (!target) {
      res.redirect(redirectBase);
      return;
    }
    const params = new URLSearchParams();
    params.set("target", target);
    res.redirect(`${redirectBase}?${params.toString()}`);
  });
}

function resolvePublicAssetsPath(): string | undefined {
  const candidates: string[] = [];
  if (process.env.COCALC_PUBLIC_ASSETS_PATH) {
    candidates.push(process.env.COCALC_PUBLIC_ASSETS_PATH);
  }
  if (process.env.COCALC_BUNDLE_DIR) {
    candidates.push(join(process.env.COCALC_BUNDLE_DIR, "public"));
  }
  candidates.push(join(__dirname, "..", "public"), join(ASSET_PATH, "public"));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
}

export function mapLiteTarget(rawUrl: string): string {
  const parsed = new URL(
    `http://host${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`,
  );
  const pathname = parsed.pathname;
  let targetPath = "";
  if (pathname.startsWith("/projects/")) {
    targetPath = pathname.slice(1);
  } else if (pathname.startsWith(`/${project_id}/`)) {
    targetPath = `projects${pathname}`;
  } else if (
    pathname === "/files" ||
    pathname.startsWith("/files/") ||
    pathname === "/new" ||
    pathname.startsWith("/new/") ||
    pathname === "/search" ||
    pathname.startsWith("/search/") ||
    pathname === "/settings" ||
    pathname.startsWith("/settings/") ||
    pathname === "/log" ||
    pathname.startsWith("/log/") ||
    pathname === "/port" ||
    pathname.startsWith("/port/") ||
    pathname === "/raw" ||
    pathname.startsWith("/raw/")
  ) {
    targetPath = `projects/${project_id}${pathname}`;
  } else {
    targetPath = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  }
  if (!targetPath) {
    targetPath = `projects/${project_id}/files/`;
  } else if (targetPath === "static/app.html") {
    return "";
  }
  return `${targetPath}${parsed.search || ""}`;
}

// Build a relative path from the current request path to the same app mount root.
// This makes redirects work both at "/" and behind strip-prefix proxies.
function toPrefixRelative(rawUrl: string, target: string): string {
  const parsed = new URL(
    `http://host${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`,
  );
  const trimmed = trimSlashes(parsed.pathname);
  if (!trimmed) {
    return target;
  }
  const depth = trimmed.split("/").length;
  return `${"../".repeat(depth)}${target}`;
}

function initProjectProxyHttp({ app }: { app: Application }) {
  attachProxyServer({
    app,
    base_url: project_id,
    host: "localhost",
  });
}

function initProjectProxyWebsocket({ httpServer }: { httpServer: AnyServer }) {
  attachProxyServer({
    httpServer,
    base_url: project_id,
    host: "localhost",
  });
}

function sanitizeHost(rawHost: string): { isHttps: boolean; hostname: string } {
  // Accept: "localhost", "0.0.0.0", "https://localhost", etc.
  const trimmed = rawHost.trim();
  const isHttps = trimmed.startsWith("https://");
  if (isHttps) {
    const u = new URL(trimmed);
    return { isHttps: true, hostname: u.hostname };
  } else if (trimmed.startsWith("http://")) {
    const u = new URL(trimmed);
    return { isHttps: false, hostname: u.hostname };
  }
  return { isHttps: false, hostname: trimmed };
}

function showURL({ url, AUTH_TOKEN }) {
  const auth = AUTH_TOKEN
    ? `?auth_token=${encodeURIComponent(AUTH_TOKEN)}`
    : "";
  console.log("*".repeat(60) + "\n");
  console.log(`CoCalc Lite Server:  ${url}${auth}`);
  openUrlIfRequested(`${url}${auth}`);
}

function openUrlIfRequested(url: string) {
  const flag = (process.env.COCALC_OPEN_BROWSER || "").toLowerCase();
  if (flag !== "1" && flag !== "true" && flag !== "yes") return;
  const platform = process.platform;
  let cmd: string;
  const args = [url];
  if (platform === "darwin") {
    cmd = fs.existsSync("/usr/bin/open") ? "/usr/bin/open" : "open";
  } else if (platform === "win32") {
    cmd = process.env.COMSPEC || "cmd.exe";
    args.unshift("/d", "/s", "/c", "start", "");
  } else {
    cmd = "xdg-open";
  }
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.once("error", (err) => {
      // headless or missing opener is expected in some deployments
      logger.debug("browser auto-open failed", {
        cmd,
        message: err?.message,
      });
    });
    child.unref();
  } catch (err: any) {
    logger.debug("browser auto-open failed to spawn", {
      cmd,
      message: err?.message,
    });
  }
}
