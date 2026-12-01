import { Button, Input, Select, Space, Spin } from "antd";
import { useEffect, useRef, useState } from "react";
import { useIntl } from "react-intl";
import { default_filename } from "@cocalc/frontend/account";
import { useRedux } from "@cocalc/frontend/app-framework";
import ShowError from "@cocalc/frontend/components/error";
import { labels } from "@cocalc/frontend/i18n";
import { useProjectContext } from "@cocalc/frontend/project/context";
import { path_split, plural } from "@cocalc/util/misc";
import CheckedFiles from "./checked-files";
import { join } from "path";
import { OUCH_FORMATS } from "@cocalc/conat/files/fs";
import { webapp_client } from "@cocalc/frontend/webapp-client";

export const defaultFormat = OUCH_FORMATS.includes("tar.gz")
  ? "tar.gz"
  : OUCH_FORMATS[0];
export const ARCHIVE_TIMEOUT_MS = 10 * 60_000;
export const STALE_DOWNLOAD_ARCHIVE_MS = 6 * 60 * 60_000;
const DOWNLOAD_ARCHIVE_PATH = "/tmp";
const TEMPORARY_DOWNLOAD_ARCHIVE_PREFIX = ".cocalc-download-archive-";
export type DownloadArchiveProgressStage = "scratch" | "cleanup" | "compress";

const ARCHIVE_SUFFIXES = ["tar", ...OUCH_FORMATS].sort(
  (a, b) => b.length - a.length,
);

export default function CreateArchive({
  clear,
  display = "inline",
  onUserFilesystemChange,
}: {
  clear: () => void;
  display?: "inline" | "modal";
  onUserFilesystemChange?: () => void;
}) {
  const [format, setFormat] = useState<string>("");
  const intl = useIntl();
  const inputRef = useRef<any>(null);
  const { actions } = useProjectContext();
  const checked_files = useRedux(["checked_files"], actions?.project_id ?? "");
  const [target, setTarget] = useState<string>(() => {
    if (checked_files?.size == 1) {
      return path_split(checked_files?.first()).tail;
    }
    return default_filename("", actions?.project_id ?? "");
  });
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  useEffect(() => {
    setTimeout(() => {
      inputRef.current?.select();
    }, 1);
  }, []);

  const doCompress = async () => {
    if (actions == null) {
      return;
    }
    const store = actions.get_store();
    if (store == null) {
      return;
    }
    try {
      setLoading(true);
      const files = checked_files.toArray();
      const path = store.get("current_path_abs") ?? "/";
      onUserFilesystemChange?.();
      await createArchive({ path, files, target, format, actions });
      clear();
    } catch (err) {
      setLoading(false);
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  if (actions == null) {
    return null;
  }

  const content = (
    <>
      <CheckedFiles
        variant={display === "modal" ? "compact" : "block"}
        maxVisible={3}
      />
      <div style={{ marginBottom: "8px", fontWeight: 500 }}>Archive name</div>
      <Space style={{ width: "100%" }} wrap>
        <Input
          ref={inputRef}
          autoFocus
          onChange={(e) => setTarget(e.target.value)}
          value={target}
          placeholder="Name of archive..."
          onPressEnter={doCompress}
          suffix={"." + format}
        />
        <SelectFormat format={format} setFormat={setFormat} />
      </Space>
      <ShowError
        setError={setError}
        error={error}
        style={{ marginTop: "15px" }}
      />
      <div style={{ marginTop: "18px", textAlign: "right" }}>
        <Space wrap>
          <Button
            onClick={() => {
              actions?.set_file_action();
            }}
          >
            {intl.formatMessage(labels.cancel)}
          </Button>
          <Button onClick={doCompress} type="primary" disabled={loading}>
            Compress {checked_files?.size} {plural(checked_files?.size, "item")}{" "}
            {loading && <Spin />}
          </Button>
        </Space>
      </div>
    </>
  );

  if (display === "modal") {
    return content;
  }

  return (
    <div>
      <div style={{ marginBottom: "10px", fontWeight: 500 }}>
        Create a downloadable {format} archive from the following{" "}
        {checked_files?.size} selected {plural(checked_files?.size, "item")}
      </div>
      {content}
    </div>
  );
}

export async function createArchive({ path, files, target, format, actions }) {
  const fs = actions.fs();
  const archiveName = getArchiveTargetName(target, format);
  const finalPath = join(path, archiveName);
  const tmpPath = join(
    path,
    `.cocalc-archive-${Date.now()}-${Math.random().toString(36).slice(2)}-${archiveName}`,
  );
  try {
    await fs.rm(tmpPath, { force: true });
    const output = await compressInProject({
      project_id: actions.project_id,
      files,
      out: tmpPath,
    });
    if (output.exit_code) {
      throw Error(
        output.stderr ||
          `Archive creation failed with code ${output.exit_code}.`,
      );
    }
    await fs.rename(tmpPath, finalPath);
    return finalPath;
  } catch (err) {
    try {
      await fs.rm(tmpPath, { force: true });
    } catch {
      // Best effort cleanup; preserve the original archive error.
    }
    throw err;
  }
}

// ouch runs inside the running project, as the project's own user, like the
// archive editor's extract; relative paths are relative to the home directory.
async function compressInProject({
  project_id,
  files,
  out,
}: {
  project_id: string;
  files: string[];
  out: string;
}) {
  return await webapp_client.exec({
    project_id,
    path: "",
    command: "ouch",
    args: ["compress", "--yes", "--quiet", "--", ...files, out],
    err_on_exit: false,
    timeout: ARCHIVE_TIMEOUT_MS / 1000,
  });
}

// The host filesystem's /tmp is the project's scratch volume, but inside the
// project /tmp is that volume only if it existed when the project started.
// The archive is written inside the project and renamed on the host, so both
// must see the same /tmp.
async function assertProjectTmpIsScratch(actions) {
  const fs = actions.fs();
  const marker = join(
    DOWNLOAD_ARCHIVE_PATH,
    `${TEMPORARY_DOWNLOAD_ARCHIVE_PREFIX}check-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`,
  );
  await fs.writeFile(marker, "");
  try {
    const output = await webapp_client.exec({
      project_id: actions.project_id,
      path: "",
      command: "/usr/bin/test",
      args: ["-e", marker],
      err_on_exit: false,
    });
    if (output.exit_code) {
      throw Error(
        "Downloading as an archive needs the project's scratch storage in /tmp, which this project does not see yet. Restart the project and try again.",
      );
    }
  } finally {
    try {
      await fs.rm(marker, { force: true });
    } catch {
      // Best effort; stale markers are removed with stale download archives.
    }
  }
}

export async function createDownloadArchive({
  files,
  target,
  format,
  actions,
  onProgress,
}) {
  onProgress?.("scratch");
  await ensureProjectScratchVolume(actions.project_id);
  await assertProjectTmpIsScratch(actions);
  onProgress?.("cleanup");
  await removeStaleDownloadArchives({ actions });
  const filename = getSafeDownloadArchiveFilename(target, format);
  onProgress?.("compress");
  const path = await createArchive({
    path: DOWNLOAD_ARCHIVE_PATH,
    files,
    target: `${TEMPORARY_DOWNLOAD_ARCHIVE_PREFIX}${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}-${filename}`,
    format,
    actions,
  });
  return { path, filename };
}

export async function removeStaleDownloadArchives({
  actions,
  maxAgeMs = STALE_DOWNLOAD_ARCHIVE_MS,
  now = Date.now(),
}: {
  actions: any;
  maxAgeMs?: number;
  now?: number;
}) {
  const fs = actions.fs();
  let names: string[];
  try {
    names = await fs.readdir(DOWNLOAD_ARCHIVE_PATH);
  } catch {
    return;
  }
  for (const name of names) {
    if (
      typeof name != "string" ||
      !name.startsWith(TEMPORARY_DOWNLOAD_ARCHIVE_PREFIX)
    ) {
      continue;
    }
    const path = join(DOWNLOAD_ARCHIVE_PATH, name);
    try {
      const stat = await fs.stat(path);
      if (now - newestFileTimestampMs(stat) < maxAgeMs) {
        continue;
      }
      await fs.rm(path, { force: true });
    } catch {
      // Best effort cleanup; a stale archive must not block a new download.
    }
  }
}

export async function removeDownloadArchive({
  path,
  actions,
}: {
  path: string;
  actions: any;
}) {
  const fs = actions.fs();
  await fs.rm(path, { force: true });
}

async function ensureProjectScratchVolume(project_id: string) {
  await webapp_client.conat_client.hub.projects.ensureProjectScratchVolume({
    project_id,
  });
}

export function getArchiveTargetName(target: string, format: string): string {
  let base = target.trim();
  for (const suffix of ARCHIVE_SUFFIXES) {
    const ext = `.${suffix}`;
    if (base.toLowerCase().endsWith(ext)) {
      base = base.slice(0, -ext.length);
      break;
    }
  }
  return `${base}.${format}`;
}

function getSafeDownloadArchiveFilename(
  target: string,
  format: string,
): string {
  const archiveName = getArchiveTargetName(target, format)
    .replace(/[\\/]+/g, "-")
    .replace(/^[.\-_\s]+/, "");
  return archiveName || `download.${format}`;
}

function newestFileTimestampMs(stat: any): number {
  let newest = 0;
  for (const field of [
    "atimeMs",
    "mtimeMs",
    "ctimeMs",
    "birthtimeMs",
    "atime",
    "mtime",
    "ctime",
    "birthtime",
  ]) {
    const value = stat?.[field];
    const ms =
      value instanceof Date
        ? value.valueOf()
        : typeof value === "number"
          ? value
          : NaN;
    if (Number.isFinite(ms)) {
      newest = Math.max(newest, ms);
    }
  }
  return newest;
}

export function SelectFormat({ format, setFormat }) {
  useEffect(() => {
    if (!OUCH_FORMATS.includes(format)) {
      if (OUCH_FORMATS.includes(localStorage.defaultCompressionFormat)) {
        setFormat(localStorage.defaultCompressionFormat);
      } else {
        setFormat(defaultFormat);
      }
    }
  }, [format]);

  return (
    <Select
      value={format}
      style={{ width: "150px" }}
      options={OUCH_FORMATS.map((value) => {
        return { value };
      })}
      onChange={(format) => {
        setFormat(format);
        localStorage.defaultCompressionFormat = format;
      }}
    />
  );
}
