/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// cSpell: ignore isdir

import {
  Button as AntdButton,
  Input as AntdInput,
  InputNumber,
  Popconfirm,
  Select as AntdSelect,
  Space,
  Typography,
} from "antd";
import * as immutable from "immutable";
import { useEffect, useState } from "react";
import { useIntl } from "react-intl";
import { CopyToClipboard } from "react-copy-to-clipboard";
import {
  Alert,
  Button,
  Checkbox,
  Col,
  Row,
  Well,
} from "@cocalc/frontend/antd-bootstrap";
import { useTypedRedux } from "@cocalc/frontend/app-framework";
import { lite } from "@cocalc/frontend/lite";
import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { Icon, LoginLink, ThemeEditorModal } from "@cocalc/frontend/components";
import { openProjectDocs } from "@cocalc/frontend/docs/navigation";
import { labels } from "@cocalc/frontend/i18n";
import {
  file_actions,
  type ProjectActions,
} from "@cocalc/frontend/project_store";
import { alert_message } from "@cocalc/frontend/alerts";
import { SelectProject } from "@cocalc/frontend/projects/select-project";
import { listSiteLicenseOverviews } from "@cocalc/frontend/purchases/api";
import { normalizeUserFacingError } from "@cocalc/frontend/components/user-facing-error";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import { useStudentProjectFunctionality } from "@cocalc/frontend/course/configuration/customize-student-project-functionality";
import type { PublicDirectoryShareSummary } from "@cocalc/conat/hub/api/public-directory-shares";
import type { SiteLicenseOverview } from "@cocalc/conat/hub/api/purchases";
import * as misc from "@cocalc/util/misc";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import DirectorySelector from "../directory-selector";
import { in_snapshot_path } from "../utils";
import CreateArchive from "./create-archive";
import Download from "./download";
import RenameFile from "./rename-file";
import {
  getSnapshotPathTarget,
  SNAPSHOTS,
} from "@cocalc/util/consts/snapshots";
import { BACKUPS } from "@cocalc/util/consts/backups";
import VmCopy from "./vm-copy";
import {
  MAX_PUBLIC_DIRECTORY_SHARE_DESCRIPTION_LENGTH,
  MAX_PUBLIC_DIRECTORY_SHARE_LICENSE_LENGTH,
  MAX_PUBLIC_DIRECTORY_SHARE_SLUG_LENGTH,
  MAX_PUBLIC_DIRECTORY_SHARE_TITLE_LENGTH,
  MAX_PUBLIC_SHARE_READER_INSTRUCTIONS_LENGTH,
} from "@cocalc/util/public-directory-share-labels";
import {
  themeDraftFromTheme,
  type ThemeEditorDraft,
} from "@cocalc/frontend/theme/types";

export const PRE_STYLE = {
  marginBottom: "15px",
  maxHeight: "80px",
  minHeight: "34px",
  fontSize: "14px",
  fontFamily: "inherit",
  color: UI_COLORS.text,
  backgroundColor: UI_COLORS.inset,
  padding: "6px 12px",
  overflowY: "auto",
  overflowX: "hidden",
  whiteSpace: "normal",
} as const;

const MAX_RENDERED_SELECTED_FILES = 500;

function defaultPublicShareSlug(): string {
  return misc.secure_random_token(12);
}

function publicShareUrl(slug: string): string {
  return `${window.location.origin}/share/${slug
    .split("/")
    .map(encodeURIComponent)
    .join("/")}`;
}

function normalizeSharePath(path: string): string {
  const raw = `${path ?? ""}`.trim().replace(/\\/g, "/");
  const home = "/home/user";
  if (raw === home) return ".";
  if (raw.startsWith(`${home}/`)) {
    const relative = raw.slice(home.length + 1).replace(/^\/+|\/+$/g, "");
    return relative || ".";
  }
  const relative = raw.replace(/^\/+|\/+$/g, "");
  return relative || ".";
}

function pathIsBlockedPublicShareRoot(path: string): boolean {
  const root = normalizeSharePath(path).split("/")[0];
  return root === SNAPSHOTS || root === BACKUPS;
}

function pathIsPublishable(path: string): boolean {
  const raw = `${path ?? ""}`.trim().replace(/\\/g, "/");
  const inHome =
    !raw.startsWith("/") ||
    raw === "/home/user" ||
    raw.startsWith("/home/user/");
  return inHome && !pathIsBlockedPublicShareRoot(path);
}

function defaultPublishTitle(path: string): string {
  return normalizeSharePath(path) === "."
    ? "Project files"
    : misc.path_split(path).tail || "Files";
}

function defaultPublishTheme(path: string): ThemeEditorDraft {
  return {
    title: defaultPublishTitle(path),
    description: "",
    color: null,
    accent_color: null,
    icon: "folder-open",
    image_blob: "",
  };
}

function publishThemeFromShare(
  share: PublicDirectoryShareSummary | null | undefined,
  path: string,
): ThemeEditorDraft {
  if (share == null) {
    return defaultPublishTheme(path);
  }
  return themeDraftFromTheme(
    {
      title: share.theme?.title ?? share.title ?? "",
      description: share.theme?.description ?? share.description ?? "",
      color: share.theme?.color ?? null,
      accent_color: share.theme?.accent_color ?? null,
      icon: share.theme?.icon ?? "folder-open",
      image_blob: share.theme?.image_blob ?? share.image ?? "",
    },
    defaultPublishTitle(path),
  );
}

interface SiteLicensePoolOption {
  value: string;
  label: string;
  site_license_id: string;
  membership_class: string;
  available_seat_count?: number | null;
}

function canManageSiteLicense(overview: SiteLicenseOverview): boolean {
  return overview.viewer_role === "admin" || overview.viewer_role === "manager";
}

function siteLicenseName(overview: SiteLicenseOverview): string {
  return (
    overview.site_license.organization_name ||
    overview.site_license.name ||
    overview.site_license.id
  );
}

export function crossProjectSingleItemDestPath({
  paths,
  destinationDirectory,
}: {
  paths: string[];
  destinationDirectory: string;
}): string {
  if (paths.length !== 1) {
    return destinationDirectory;
  }
  const sourceName = misc.path_split(paths[0].replace(/\/+$/, "")).tail;
  if (!sourceName) {
    return destinationDirectory;
  }
  const directory = destinationDirectory.replace(/\/+$/, "");
  if (!directory) {
    return sourceName;
  }
  if (directory === "/") {
    return `/${sourceName}`;
  }
  return `${directory}/${sourceName}`;
}

export function crossProjectCopySourcePath(paths: string[]): string | string[] {
  return paths.length === 1 ? paths[0] : paths;
}

type FileAction = undefined | keyof typeof file_actions;

interface Props {
  checked_files: immutable.Set<string>;
  display?: "inline" | "modal";
  file_action: FileAction;
  current_path: string;
  project_id: string;
  actions: ProjectActions;
  onUserFilesystemChange?: () => void;
  readOnlySource?: boolean;
}

export function ActionBox({
  checked_files,
  display = "inline",
  file_action,
  current_path,
  project_id,
  actions,
  onUserFilesystemChange,
  readOnlySource = false,
}: Props) {
  const intl = useIntl();
  const projectLabel = intl.formatMessage(labels.project);
  const user_type = useTypedRedux("account", "user_type");
  const account_id = useTypedRedux("account", "account_id");
  const isAdmin = !!useTypedRedux("account", "is_admin");
  const { disableSharing } = useStudentProjectFunctionality(project_id);
  const project_map = useTypedRedux("projects", "project_map");
  const project = project_map?.get?.(project_id);
  const projectGroup = account_id
    ? project?.getIn?.(["users", account_id, "group"])
    : undefined;
  const canDeleteSnapshotPaths =
    isAdmin ||
    projectGroup === "owner" ||
    project?.get?.("allow_collaborator_destructive_storage_actions") === true;
  const dnd_copy_dest = useTypedRedux(
    { project_id },
    "copy_destination_project_id",
  );
  const [copy_destination_directory, set_copy_destination_directory] =
    useState<string>(readOnlySource || dnd_copy_dest ? "" : current_path);
  const [copy_destination_project_id, set_copy_destination_project_id] =
    useState<string | undefined>(
      readOnlySource ? undefined : (dnd_copy_dest ?? project_id),
    );
  const [move_destination, set_move_destination] =
    useState<string>(current_path);
  const [show_different_project, set_show_different_project] =
    useState<boolean>(
      readOnlySource || (!!dnd_copy_dest && dnd_copy_dest !== project_id),
    );
  const [overwrite, set_overwrite] = useState<boolean>(true);
  const [copying, setCopying] = useState<boolean>(false);
  const [deleteWithSudo, setDeleteWithSudo] = useState<boolean>(false);
  const [deleteFromSnapshots, setDeleteFromSnapshots] =
    useState<boolean>(false);
  const [publishTitle, setPublishTitle] = useState<string>("");
  const [publishDescription, setPublishDescription] = useState<string>("");
  const [publishReaderInstructions, setPublishReaderInstructions] =
    useState<string>("");
  const [publishLicense, setPublishLicense] = useState<string>("");
  const [publishSlug, setPublishSlug] = useState<string>("");
  const [publishThemeOpen, setPublishThemeOpen] = useState<boolean>(false);
  const [publishTheme, setPublishTheme] = useState<ThemeEditorDraft>(() =>
    defaultPublishTheme(""),
  );
  const [publishUrl, setPublishUrl] = useState<string>("");
  const [publishError, setPublishError] = useState<string>("");
  const [publishing, setPublishing] = useState<boolean>(false);
  const [publishShareLoading, setPublishShareLoading] =
    useState<boolean>(false);
  const [existingPublishShare, setExistingPublishShare] =
    useState<PublicDirectoryShareSummary | null>(null);
  const [publishGrantOnCopy, setPublishGrantOnCopy] = useState<boolean>(false);
  const [publishCopyRequiresGrant, setPublishCopyRequiresGrant] =
    useState<boolean>(true);
  const [publishSiteLicenseOverviews, setPublishSiteLicenseOverviews] =
    useState<SiteLicenseOverview[]>([]);
  const [publishSiteLicensesLoading, setPublishSiteLicensesLoading] =
    useState<boolean>(false);
  const [publishSiteLicensePoolId, setPublishSiteLicensePoolId] =
    useState<string>("");
  const [publishSiteLicenseDurationDays, setPublishSiteLicenseDurationDays] =
    useState<number>(30);
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();
  const bodyStyle =
    display === "modal"
      ? undefined
      : {
          margin: "15px 30px",
          overflowY: "auto" as const,
          maxHeight: "50vh",
          backgroundColor: UI_COLORS.surface,
        };

  useEffect(() => {
    if (readOnlySource || !dnd_copy_dest || dnd_copy_dest === project_id) {
      return;
    }
    set_show_different_project(true);
    set_copy_destination_project_id(dnd_copy_dest);
    set_copy_destination_directory("");
  }, [dnd_copy_dest, project_id, readOnlySource]);

  useEffect(() => {
    return () => {
      if (dnd_copy_dest) {
        actions.setState({ copy_destination_project_id: undefined });
      }
    };
  }, [actions, dnd_copy_dest]);

  useEffect(() => {
    if (lite || file_action !== "publish") {
      return;
    }
    const path = checked_files.first();
    if (typeof path !== "string") {
      return;
    }
    const defaultTheme = defaultPublishTheme(path);
    setPublishTitle((cur) => cur || defaultTheme.title);
    setPublishTheme((cur) => (cur.title ? cur : defaultTheme));
    setPublishSlug((cur) => cur || defaultPublicShareSlug());
    let canceled = false;
    setPublishShareLoading(true);
    setExistingPublishShare(null);
    const sharePath = normalizeSharePath(path);
    webapp_client.conat_client.hub.publicDirectoryShares
      .listProject({
        project_id,
        path: sharePath,
        include_disabled: false,
        limit: 10,
      })
      .then((result) => {
        if (canceled) return;
        const share = result.shares.find(
          (share) => normalizeSharePath(share.path) === sharePath,
        );
        setExistingPublishShare(share ?? null);
        if (share) {
          const theme = publishThemeFromShare(share, path);
          setPublishTheme(theme);
          setPublishTitle(theme.title);
          setPublishDescription(theme.description);
          setPublishReaderInstructions(share.reader_instructions ?? "");
          setPublishLicense(share.license ?? "");
          setPublishSlug(share.slug);
          setPublishUrl(publicShareUrl(share.slug));
          setPublishGrantOnCopy(share.site_license_grant_on_copy === true);
          setPublishCopyRequiresGrant(
            share.site_license_copy_requires_grant === true,
          );
          setPublishSiteLicensePoolId(share.site_license_pool_id ?? "");
          setPublishSiteLicenseDurationDays(
            share.site_license_duration_days ?? 30,
          );
        }
      })
      .catch((err) => {
        if (!canceled) {
          setPublishError(normalizeUserFacingError(err).message);
        }
      })
      .finally(() => {
        if (!canceled) setPublishShareLoading(false);
      });
    return () => {
      canceled = true;
    };
  }, [checked_files, file_action, project_id]);

  useEffect(() => {
    if (lite || file_action !== "publish" || user_type !== "signed_in") {
      setPublishSiteLicenseOverviews([]);
      setPublishSiteLicensePoolId("");
      return;
    }
    let canceled = false;
    setPublishSiteLicensesLoading(true);
    listSiteLicenseOverviews()
      .then((overviews) => {
        if (canceled) return;
        const manageable = overviews.filter(canManageSiteLicense);
        setPublishSiteLicenseOverviews(manageable);
        const poolIds = new Set(
          manageable.flatMap((overview) =>
            overview.pools.map((pool) => pool.id),
          ),
        );
        setPublishSiteLicensePoolId((current) =>
          current && poolIds.has(current) ? current : "",
        );
      })
      .catch(() => {
        if (canceled) return;
        setPublishSiteLicenseOverviews([]);
        setPublishSiteLicensePoolId("");
      })
      .finally(() => {
        if (!canceled) {
          setPublishSiteLicensesLoading(false);
        }
      });
    return () => {
      canceled = true;
    };
  }, [account_id, file_action, user_type]);

  function clear() {
    actions.set_all_files_unchecked();
    setDeleteWithSudo(false);
    setDeleteFromSnapshots(false);
    setPublishTitle("");
    setPublishDescription("");
    setPublishReaderInstructions("");
    setPublishLicense("");
    setPublishSlug("");
    setPublishTheme(defaultPublishTheme(""));
    setPublishThemeOpen(false);
    setPublishUrl("");
    setPublishError("");
    setPublishing(false);
    setExistingPublishShare(null);
    if (dnd_copy_dest) {
      actions.setState({ copy_destination_project_id: undefined });
    }
    setTimeout(() => {
      actions.set_file_action();
    }, 1);
  }

  function cancel_action(): void {
    clear();
  }

  function render_selected_files_list({
    large = false,
  }: { large?: boolean } = {}) {
    const selectedFiles = checked_files.toArray().sort((a, b) =>
      a.localeCompare(b, undefined, {
        sensitivity: "base",
        numeric: true,
      }),
    );
    const visibleFiles = selectedFiles.slice(0, MAX_RENDERED_SELECTED_FILES);
    const hiddenCount = selectedFiles.length - visibleFiles.length;
    return (
      <div
        style={{
          ...PRE_STYLE,
          ...(large
            ? {
                maxHeight: "min(34vh, 320px)",
                marginBottom: "12px",
              }
            : undefined),
        }}
        data-testid="selected-files-list"
      >
        {visibleFiles.map((name) => (
          <div
            key={name}
            title={name}
            style={{
              overflowWrap: "anywhere",
              borderBottom: `1px solid ${UI_COLORS.border}`,
              padding: "2px 0",
            }}
          >
            {misc.path_split(name).tail}
          </div>
        ))}
        {hiddenCount > 0 && (
          <div
            style={{
              marginTop: "6px",
              fontStyle: "italic",
              color: UI_COLORS.secondary,
            }}
          >
            ... and {hiddenCount} more selected{" "}
            {misc.plural(hiddenCount, "item")}
          </div>
        )}
      </div>
    );
  }

  function snapshotPruneTarget(path: string): string | undefined {
    const target = getSnapshotPathTarget(path);
    if (target?.kind === "snapshots-root" || target?.kind === "snapshot") {
      return;
    }
    if (target?.kind === "snapshot-entry") {
      return target.relativePath;
    }
    return path;
  }

  function selectedSnapshotPruneState() {
    let hasPrunablePath = false;
    let hasUnprunableSnapshotSelection = false;
    for (const path of checked_files) {
      if (snapshotPruneTarget(path) == null) {
        hasUnprunableSnapshotSelection = true;
      } else {
        hasPrunablePath = true;
      }
    }
    return { hasPrunablePath, hasUnprunableSnapshotSelection };
  }

  function snapshotPruneDisabledReason(): string | undefined {
    const { hasPrunablePath, hasUnprunableSnapshotSelection } =
      selectedSnapshotPruneState();
    if (!hasPrunablePath || hasUnprunableSnapshotSelection) {
      return `This option is only for ordinary files or paths inside ${SNAPSHOTS}, not ${SNAPSHOTS} itself or whole snapshots.`;
    }
    if (!canDeleteSnapshotPaths) {
      return "Only project owners can delete snapshot history unless the owner enables Storage history for collaborators.";
    }
  }

  const snapshotPruneReason = snapshotPruneDisabledReason();
  const snapshotPruneDisabled = snapshotPruneReason != null;

  useEffect(() => {
    if (snapshotPruneDisabled && deleteFromSnapshots) {
      setDeleteFromSnapshots(false);
    }
  }, [deleteFromSnapshots, snapshotPruneDisabled]);

  function render_delete_from_snapshots_checkbox() {
    return (
      <div style={{ marginBottom: "12px" }}>
        <Checkbox
          checked={deleteFromSnapshots}
          disabled={snapshotPruneDisabled}
          onChange={(e) => setDeleteFromSnapshots(e.target.checked)}
        >
          Delete this path in ALL snapshots
        </Checkbox>
        <div
          style={{
            color: snapshotPruneDisabled
              ? UI_COLORS.muted
              : UI_COLORS.secondary,
            fontSize: "13px",
            marginTop: "4px",
          }}
        >
          {snapshotPruneReason ??
            `This erases matching paths from ${SNAPSHOTS} history. It does not delete backup copies in ${BACKUPS}. This requires fresh authentication.`}
        </div>
      </div>
    );
  }

  async function delete_click(): Promise<void> {
    const paths = checked_files.toArray();
    await runFreshAuthAction(async () => {
      await actions.deleteFiles({
        paths,
        sudo: deleteWithSudo,
        deleteFromSnapshots:
          deleteFromSnapshots && !snapshotPruneDisabled ? true : false,
      });
      for (const path of paths) {
        actions.close_tab(path);
      }
      onUserFilesystemChange?.();
      clear();
    });
  }

  function render_delete() {
    const { size } = checked_files;
    if (display === "modal") {
      return (
        <div>
          <div
            style={{
              marginBottom: "16px",
              color: UI_COLORS.text,
              lineHeight: 1.5,
            }}
          >
            <div style={{ fontWeight: 500, marginBottom: "8px" }}>
              This will immediately remove the selected items from disk.
            </div>
            Older backups may still be available in{" "}
            <a
              href=""
              onClick={(e) => {
                e.preventDefault();
                actions.open_directory(SNAPSHOTS);
              }}
            >
              {SNAPSHOTS}
            </a>{" "}
            and{" "}
            <a
              href=""
              onClick={(e) => {
                e.preventDefault();
                actions.open_directory(BACKUPS);
              }}
            >
              {BACKUPS}
            </a>
            .
          </div>
          {render_selected_files_list({ large: true })}
          {render_delete_from_snapshots_checkbox()}
          <div style={{ marginBottom: "12px" }}>
            <Checkbox
              checked={deleteWithSudo}
              onChange={(e) => setDeleteWithSudo(e.target.checked)}
            >
              Delete using elevated permissions
            </Checkbox>
          </div>
          <div style={{ textAlign: "right" }}>
            <Space>
              <AntdButton onClick={cancel_action}>Cancel</AntdButton>
              <AntdButton danger onClick={() => void delete_click()}>
                <Icon name="trash" /> Delete {size} {misc.plural(size, "Item")}
              </AntdButton>
            </Space>
          </div>
        </div>
      );
    }

    return (
      <div>
        <Row>
          <Col sm={5} style={{ color: UI_COLORS.secondary }}>
            {render_selected_files_list()}
          </Col>
        </Row>
        <Row style={{ marginBottom: "10px" }}>
          <Col sm={12}>
            Deleting a file immediately deletes it from the disk, freeing up
            space.
            <div>
              Older backups of your files may still be available in the{" "}
              <a
                href=""
                onClick={(e) => {
                  e.preventDefault();
                  actions.open_directory(SNAPSHOTS);
                }}
              >
                {SNAPSHOTS}
              </a>{" "}
              and{" "}
              <a
                href=""
                onClick={(e) => {
                  e.preventDefault();
                  actions.open_directory(BACKUPS);
                }}
              >
                {BACKUPS}
              </a>{" "}
              directories.
            </div>
          </Col>
        </Row>
        <Row style={{ marginBottom: "10px" }}>
          <Col sm={12}>
            {render_delete_from_snapshots_checkbox()}
            <Checkbox
              checked={deleteWithSudo}
              onChange={(e) => setDeleteWithSudo(e.target.checked)}
            >
              Delete using elevated permissions
            </Checkbox>
          </Col>
        </Row>
        <Row>
          <Col sm={12}>
            <Space>
              <AntdButton onClick={cancel_action}>Cancel</AntdButton>
              <AntdButton danger onClick={() => void delete_click()}>
                <Icon name="trash" /> Delete {size} {misc.plural(size, "Item")}
              </AntdButton>
            </Space>
          </Col>
        </Row>
      </div>
    );
  }

  function move_click(): void {
    onUserFilesystemChange?.();
    actions.moveFiles({
      src: checked_files.toArray(),
      dest: move_destination,
    });
    clear();
  }

  function valid_move_input(): boolean {
    const src_path = misc.path_split(checked_files.first()).head;
    let dest = move_destination.trim();
    if (dest === src_path) {
      return false;
    }
    if (misc.contains(dest, "//")) {
      return false;
    }
    if (dest.length > 1 && dest.charAt(dest.length - 1) === "/") {
      dest = dest.slice(0, dest.length - 1);
    }
    return dest !== current_path;
  }

  function render_move() {
    const { size } = checked_files;
    return (
      <div>
        <Row>
          <Col sm={5} style={{ color: UI_COLORS.secondary }}>
            <h4>Move files to a directory</h4>
            {render_selected_files_list()}
            <Space>
              <Button onClick={cancel_action}>Cancel</Button>
              <AntdButton
                type="primary"
                onClick={move_click}
                disabled={!valid_move_input()}
              >
                Move {size} {misc.plural(size, "Item")}
              </AntdButton>
            </Space>
          </Col>
          <Col
            sm={5}
            style={{ color: UI_COLORS.secondary, marginBottom: "15px" }}
          >
            <h4>Destination: {move_destination}</h4>
            <DirectorySelector
              title="Select Move Destination Folder"
              key="move_destination"
              onSelect={(move_destination: string) =>
                set_move_destination(move_destination)
              }
              project_id={project_id}
              startingPath={current_path}
              allowAbsolutePaths
              isExcluded={(path) => checked_files.has(path)}
              style={{ width: "100%" }}
              bodyStyle={{ maxHeight: "250px" }}
            />
          </Col>
        </Row>
      </div>
    );
  }

  function render_different_project_dialog() {
    if (show_different_project) {
      return (
        <Col
          sm={4}
          style={{ color: UI_COLORS.secondary, marginBottom: "15px" }}
        >
          <h4>Target {projectLabel}</h4>
          <SelectProject
            at_top={readOnlySource ? undefined : [project_id]}
            exclude={readOnlySource ? [project_id] : undefined}
            fullCollaboratorOnly
            value={copy_destination_project_id}
            onChange={(copy_destination_project_id) => {
              if (copy_destination_project_id) {
                set_copy_destination_project_id(copy_destination_project_id);
              } else {
                set_copy_destination_project_id(undefined);
              }
            }}
          />
          {render_copy_different_project_options()}
        </Col>
      );
    }
  }

  function render_copy_different_project_options() {
    if (
      copy_destination_project_id &&
      project_id !== copy_destination_project_id
    ) {
      return (
        <div>
          <Checkbox onChange={(e) => set_overwrite((e.target as any).checked)}>
            Overwrite existing files or directories
          </Checkbox>
        </div>
      );
    }
  }

  async function copy_click(): Promise<void> {
    if (copying) return;
    const destination_project_id = copy_destination_project_id;
    const destination_directory = copy_destination_directory;
    const paths = checked_files.toArray();
    if (show_different_project && !destination_project_id) {
      alert_message({
        type: "error",
        title: "Copy failed",
        message:
          "Select a destination project before copying to a different project.",
      });
      return;
    }
    if (readOnlySource && destination_project_id === project_id) {
      alert_message({
        type: "error",
        title: "Copy failed",
        message: "Viewers can only copy files out to a different project.",
      });
      return;
    }
    setCopying(true);
    try {
      // Copy is a filesystem operation, so flush editors in this browser first.
      await actions.save_all_files();
      if (
        destination_project_id != undefined &&
        project_id !== destination_project_id
      ) {
        onUserFilesystemChange?.();
        void actions.copyPathBetweenProjects({
          src: { project_id, path: crossProjectCopySourcePath(paths) },
          dest: {
            project_id: destination_project_id,
            path: crossProjectSingleItemDestPath({
              paths,
              destinationDirectory: destination_directory,
            }),
          },
          options: { force: overwrite, recursive: true },
        });
      } else {
        onUserFilesystemChange?.();
        void actions.copyPaths({
          src: paths,
          dest: destination_directory,
        });
      }
      clear();
    } catch (err) {
      alert_message({
        type: "error",
        title: "Copy failed",
        message: `Unable to save open files before copying: ${err}`,
      });
    } finally {
      setCopying(false);
    }
  }

  function valid_copy_input(): boolean {
    const src_path = misc.path_split(checked_files.first()).head;
    const input = copy_destination_directory;

    if (input === src_path && project_id === copy_destination_project_id) {
      return false;
    }
    if (!copy_destination_project_id) {
      return false;
    }
    if (readOnlySource && project_id === copy_destination_project_id) {
      return false;
    }
    if (input === current_path && project_id === copy_destination_project_id) {
      return false;
    }
    return true;
  }

  function render_copy_description() {
    for (const path of checked_files) {
      if (in_snapshot_path(path)) {
        return (
          <>
            <h4>Restore files from backup</h4>
            {render_selected_files_list()}
          </>
        );
      }
    }
    return (
      <>
        <div style={{ display: "flex" }}>
          <h4>{readOnlySource ? "Read-only items" : "Items"} </h4>

          {!readOnlySource && (
            <div style={{ flex: 1, textAlign: "right" }}>
              <AntdButton
                onClick={() => {
                  const show = !show_different_project;
                  set_show_different_project(show);
                  if (show) {
                    set_copy_destination_project_id(project_id);
                    set_copy_destination_directory(current_path);
                  } else {
                    set_copy_destination_project_id(project_id);
                    set_copy_destination_directory("");
                  }
                }}
              >
                {show_different_project
                  ? "Copy to this project..."
                  : "Copy to a different project..."}
              </AntdButton>
            </div>
          )}
        </div>
        {readOnlySource && (
          <Alert bsStyle="info">
            Viewer access is read-only. You can copy allowed files to a project
            where you are a collaborator.
          </Alert>
        )}
        <div>{render_selected_files_list()}</div>
        {!readOnlySource && (
          <p>
            Copy uses saved files on disk. CoCalc first saves files open in this
            browser; changes open only in another browser must be saved there
            first.
          </p>
        )}
        {!readOnlySource && show_different_project && (
          <p>
            A copy to a project on another host is made from a backup taken when
            the copy starts, a single point-in-time snapshot. It cannot include
            files larger than this project&apos;s disk quota; CoCalc lists any
            such files and asks first.
          </p>
        )}
      </>
    );
  }

  function render_copy() {
    const { size } = checked_files;
    const signed_in = user_type === "signed_in";
    if (!signed_in) {
      return (
        <div>
          <LoginLink />
          <Row>
            <Col sm={12}>
              <Space>
                <Button onClick={cancel_action}>Cancel</Button>
                <Button bsStyle="primary" disabled={true}>
                  <Icon name="files" /> Copy {size} {misc.plural(size, "item")}
                </Button>
              </Space>
            </Col>
          </Row>
        </div>
      );
    } else {
      return (
        <div>
          <Row>
            <Col
              sm={show_different_project ? 4 : 5}
              style={{ color: UI_COLORS.secondary }}
            >
              {render_copy_description()}
              <Space>
                <AntdButton onClick={cancel_action}>Cancel</AntdButton>
                <AntdButton
                  type="primary"
                  onClick={copy_click}
                  disabled={copying || !valid_copy_input()}
                  loading={copying}
                >
                  <Icon name="files" /> Copy {size} {misc.plural(size, "Item")}
                </AntdButton>
              </Space>
            </Col>
            {render_different_project_dialog()}
            <Col
              sm={show_different_project ? 4 : 5}
              style={{ color: UI_COLORS.secondary }}
            >
              <h4
                style={
                  !show_different_project ? { minHeight: "25px" } : undefined
                }
              >
                Destination:{" "}
                {copy_destination_directory === ""
                  ? "Home Directory"
                  : copy_destination_directory}
              </h4>
              {show_different_project && !copy_destination_project_id ? (
                <Alert bsStyle="warning" style={{ marginTop: "10px" }}>
                  Select a destination project.
                </Alert>
              ) : (
                <DirectorySelector
                  title={"Destination"}
                  onSelect={(value: string) =>
                    set_copy_destination_directory(value)
                  }
                  key="copy_destination_directory"
                  startingPath={current_path}
                  project_id={copy_destination_project_id ?? project_id}
                  allowAbsolutePaths
                  style={{ width: "100%" }}
                  bodyStyle={{ maxHeight: "250px" }}
                />
              )}
            </Col>
          </Row>
        </div>
      );
    }
  }

  function siteLicensePoolOptions(): SiteLicensePoolOption[] {
    return publishSiteLicenseOverviews.flatMap((overview) =>
      overview.pools.map((pool) => {
        const poolName = pool.pool_name || pool.membership_class;
        const seatCount =
          pool.available_seat_count == null
            ? "unknown seats"
            : `${pool.available_seat_count} available`;
        return {
          value: pool.id,
          label: `${siteLicenseName(overview)}: ${poolName} (${pool.membership_class}, ${seatCount})`,
          site_license_id: overview.site_license.id,
          membership_class: pool.membership_class,
          available_seat_count: pool.available_seat_count,
        };
      }),
    );
  }

  function updatePublishTheme(patch: Partial<ThemeEditorDraft>): void {
    setPublishTheme((current) => ({ ...current, ...patch }));
    if (patch.title !== undefined) {
      setPublishTitle(patch.title);
    }
    if (patch.description !== undefined) {
      setPublishDescription(patch.description);
    }
  }

  async function savePublication(): Promise<void> {
    const path = checked_files.first();
    if (typeof path !== "string") {
      return;
    }
    const selectedPool = siteLicensePoolOptions().find(
      (option) => option.value === publishSiteLicensePoolId,
    );
    setPublishing(true);
    setPublishError("");
    setPublishUrl("");
    try {
      const payload = existingPublishShare
        ? {
            id: existingPublishShare.id,
            slug: publishSlug,
            title: publishTheme.title || publishTitle,
            description: publishTheme.description || publishDescription,
            reader_instructions: publishReaderInstructions,
            license: publishLicense,
            image: publishTheme.image_blob,
            theme: publishTheme,
            site_license_grant_on_copy: publishGrantOnCopy,
            site_license_copy_requires_grant: publishCopyRequiresGrant,
            site_license_id: publishGrantOnCopy
              ? selectedPool?.site_license_id
              : undefined,
            site_license_pool_id: publishGrantOnCopy
              ? selectedPool?.value
              : undefined,
            site_license_duration_days: publishGrantOnCopy
              ? publishSiteLicenseDurationDays
              : undefined,
          }
        : {
            project_id,
            path,
            slug: publishSlug,
            title: publishTheme.title || publishTitle,
            description: publishTheme.description || publishDescription,
            reader_instructions: publishReaderInstructions,
            license: publishLicense,
            image: publishTheme.image_blob,
            theme: publishTheme,
            site_license_grant_on_copy: publishGrantOnCopy,
            site_license_copy_requires_grant: publishCopyRequiresGrant,
            site_license_id: publishGrantOnCopy
              ? selectedPool?.site_license_id
              : undefined,
            site_license_pool_id: publishGrantOnCopy
              ? selectedPool?.value
              : undefined,
            site_license_duration_days: publishGrantOnCopy
              ? publishSiteLicenseDurationDays
              : undefined,
          };
      const share = await webapp_client.conat_client.callHubApi({
        name: existingPublishShare
          ? "publicDirectoryShares.update"
          : "publicDirectoryShares.create",
        project_id,
        timeout: 30000,
        args: [payload],
      });
      const url = publicShareUrl(share.slug);
      setExistingPublishShare(share);
      setPublishUrl(url);
      await navigator.clipboard.writeText(url).catch(() => {});
      alert_message({
        type: "success",
        message:
          existingPublishShare == null
            ? "Path published. The unlisted share link was copied to your clipboard."
            : "Publication updated. The unlisted share link was copied to your clipboard.",
      });
    } catch (err) {
      setPublishError(normalizeUserFacingError(err).message);
    } finally {
      setPublishing(false);
    }
  }

  async function unpublishPath(): Promise<void> {
    if (!existingPublishShare) {
      return;
    }
    setPublishing(true);
    setPublishError("");
    try {
      await webapp_client.conat_client.callHubApi({
        name: "publicDirectoryShares.update",
        project_id,
        timeout: 30000,
        args: [{ id: existingPublishShare.id, disabled: true }],
      });
      setExistingPublishShare(null);
      setPublishUrl("");
      alert_message({
        type: "success",
        message: "Path unpublished.",
      });
    } catch (err) {
      setPublishError(normalizeUserFacingError(err).message);
    } finally {
      setPublishing(false);
    }
  }

  function render_publish() {
    const path = checked_files.first();
    if (typeof path !== "string") {
      return (
        <Alert bsStyle="warning">
          Select one file or directory to publish.
        </Alert>
      );
    }
    if (lite) {
      return null;
    }
    if (!pathIsPublishable(path)) {
      return (
        <Alert bsStyle="warning">
          Only files and directories in <code>/home/user</code> can be
          published. <code>{SNAPSHOTS}</code> and <code>{BACKUPS}</code> are
          excluded from public sharing.
        </Alert>
      );
    }
    if (readOnlySource) {
      return (
        <Alert bsStyle="warning">
          View-only project access cannot publish files or directories.
        </Alert>
      );
    }
    if (disableSharing) {
      return (
        <Alert bsStyle="warning">
          Publishing is disabled by this course's student project settings.
        </Alert>
      );
    }
    if (user_type !== "signed_in") {
      return <LoginLink />;
    }
    const displayPath = normalizeSharePath(path);
    const poolOptions = siteLicensePoolOptions();
    const publishThemeError =
      publishTheme.title.length > MAX_PUBLIC_DIRECTORY_SHARE_TITLE_LENGTH
        ? `Title must be at most ${MAX_PUBLIC_DIRECTORY_SHARE_TITLE_LENGTH} characters`
        : publishTheme.description.length >
            MAX_PUBLIC_DIRECTORY_SHARE_DESCRIPTION_LENGTH
          ? `Description must be at most ${MAX_PUBLIC_DIRECTORY_SHARE_DESCRIPTION_LENGTH} characters`
          : publishReaderInstructions.length >
              MAX_PUBLIC_SHARE_READER_INSTRUCTIONS_LENGTH
            ? `Reader instructions must be at most ${MAX_PUBLIC_SHARE_READER_INSTRUCTIONS_LENGTH} characters`
            : undefined;
    const canPublish =
      publishSlug.trim().length > 0 &&
      publishThemeError == null &&
      !publishing &&
      !publishShareLoading &&
      (!publishGrantOnCopy || publishSiteLicensePoolId.trim().length > 0);
    const openPublishingDocs = () =>
      openProjectDocs({
        projectId: project_id,
        slug: "projects/publish-files",
      });
    return (
      <Space vertical size="middle" style={{ width: "100%" }}>
        {existingPublishShare ? (
          <Alert bsStyle="success">
            <Space vertical size={8} style={{ width: "100%" }}>
              <span>
                <code>{displayPath}</code> is already published at{" "}
                <a
                  href={publicShareUrl(existingPublishShare.slug)}
                  target="_blank"
                  rel="noreferrer"
                >
                  {publicShareUrl(existingPublishShare.slug)}
                </a>
                . Edit the metadata below or unpublish it.
              </span>
              <AntdButton
                size="small"
                icon={<Icon name="book" />}
                onClick={openPublishingDocs}
              >
                Open publishing docs
              </AntdButton>
            </Space>
          </Alert>
        ) : (
          <Alert bsStyle="info">
            <Space vertical size={8} style={{ width: "100%" }}>
              <span>
                Publish <code>{displayPath}</code> as an unlisted shared file or
                directory. Viewers must know the URL and be signed in to CoCalc.
                Your membership tier limits how many paths you can publish.
              </span>
              <AntdButton
                size="small"
                icon={<Icon name="book" />}
                onClick={openPublishingDocs}
              >
                Open publishing docs
              </AntdButton>
            </Space>
          </Alert>
        )}
        {publishShareLoading ? (
          <Alert bsStyle="info">
            Checking whether this path is already published...
          </Alert>
        ) : null}
        <div>
          <Typography.Text strong>Branding</Typography.Text>
          <div
            style={{
              alignItems: "center",
              background: publishTheme.accent_color
                ? `${publishTheme.accent_color}22`
                : UI_COLORS.inset,
              border: `1px solid ${publishTheme.color ?? UI_COLORS.border}`,
              borderRadius: 8,
              display: "flex",
              gap: 12,
              marginTop: 6,
              padding: 10,
            }}
          >
            <div
              style={{
                alignItems: "center",
                background: publishTheme.accent_color ?? UI_COLORS.border,
                borderRadius: 8,
                color: publishTheme.color ?? undefined,
                display: "flex",
                flex: "0 0 auto",
                height: 42,
                justifyContent: "center",
                width: 42,
              }}
            >
              <Icon name={(publishTheme.icon || "folder-open") as any} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Typography.Text strong>
                {publishTheme.title || "Untitled publication"}
              </Typography.Text>
              <div>
                <Typography.Text type="secondary">
                  {publishTheme.description || "No description"}
                </Typography.Text>
              </div>
              {publishTheme.image_blob ? (
                <Typography.Text type="secondary">
                  Image selected
                </Typography.Text>
              ) : null}
            </div>
            <AntdButton onClick={() => setPublishThemeOpen(true)}>
              Edit branding...
            </AntdButton>
          </div>
          <ThemeEditorModal
            open={publishThemeOpen}
            title="Edit publication branding"
            value={publishTheme}
            onChange={updatePublishTheme}
            onCancel={() => setPublishThemeOpen(false)}
            onSave={() => setPublishThemeOpen(false)}
            projectId={project_id}
            defaultIcon="folder-open"
            error={publishThemeError}
          />
        </div>
        <div>
          <Typography.Text strong>Reader instructions override</Typography.Text>
          <AntdInput.TextArea
            aria-label="Reader instructions override"
            value={publishReaderInstructions}
            onChange={(event) =>
              setPublishReaderInstructions(event.target.value)
            }
            maxLength={MAX_PUBLIC_SHARE_READER_INSTRUCTIONS_LENGTH}
            autoSize={{ minRows: 3, maxRows: 10 }}
            placeholder="Optional Markdown instructions for this publication only"
            showCount
          />
          <Typography.Text type="secondary">
            Leave blank to use the account-wide reader instructions configured
            in Public shares settings.
          </Typography.Text>
        </div>
        <div>
          <Typography.Text strong>License</Typography.Text>
          <AntdInput
            value={publishLicense}
            onChange={(e) => setPublishLicense(e.target.value)}
            maxLength={MAX_PUBLIC_DIRECTORY_SHARE_LICENSE_LENGTH}
            placeholder="Optional license, e.g. CC-BY 4.0"
            showCount
          />
        </div>
        <div>
          <Typography.Text strong>Share path</Typography.Text>
          <AntdInput
            value={publishSlug}
            onChange={(e) => setPublishSlug(e.target.value)}
            addonBefore="/share/"
            maxLength={MAX_PUBLIC_DIRECTORY_SHARE_SLUG_LENGTH}
            placeholder="random-token or custom/path"
            showCount
          />
          <Typography.Text type="secondary">
            New shares default to an unguessable random token. Replace it with a
            readable path if you want a cleaner URL.
          </Typography.Text>
        </div>
        <div>
          <Checkbox
            checked={publishGrantOnCopy}
            onChange={(e) => setPublishGrantOnCopy(e.target.checked)}
          >
            Offer temporary membership when viewers copy this publication
          </Checkbox>
          {publishGrantOnCopy ? (
            <Space
              vertical
              size="small"
              style={{ width: "100%", marginTop: 8 }}
            >
              <Alert bsStyle="info">
                Viewers who copy this share will be offered a temporary
                membership seat from the selected site-license pool. If the pool
                is full, the file copy still proceeds on the free tier.
              </Alert>
              <div>
                <Typography.Text strong>Site-license tier</Typography.Text>
                <AntdSelect
                  style={{ width: "100%" }}
                  loading={publishSiteLicensesLoading}
                  value={publishSiteLicensePoolId || undefined}
                  onChange={(value) => setPublishSiteLicensePoolId(value)}
                  placeholder="Select a managed site-license pool"
                  options={poolOptions.map((option) => ({
                    value: option.value,
                    label: option.label,
                  }))}
                />
              </div>
              {poolOptions.length === 0 && !publishSiteLicensesLoading ? (
                <Alert bsStyle="warning">
                  No managed site-license pools are available for your account.
                </Alert>
              ) : null}
              <Space>
                <Typography.Text strong>Duration</Typography.Text>
                <InputNumber
                  min={1}
                  max={365}
                  value={publishSiteLicenseDurationDays}
                  onChange={(value) =>
                    setPublishSiteLicenseDurationDays(Number(value ?? 30))
                  }
                />
                <Typography.Text>days</Typography.Text>
              </Space>
              <Checkbox
                checked={publishCopyRequiresGrant}
                onChange={(e) => setPublishCopyRequiresGrant(e.target.checked)}
              >
                Block copying if the grant fails for a reason other than the
                pool being full
              </Checkbox>
            </Space>
          ) : null}
        </div>
        {publishError ? (
          <Alert bsStyle="danger">{publishError}</Alert>
        ) : publishUrl ? (
          <Alert bsStyle="success">
            <Space size={6} wrap>
              <span>Published at</span>
              <a href={publishUrl} target="_blank" rel="noreferrer">
                {publishUrl}
              </a>
              <CopyToClipboard
                text={publishUrl}
                onCopy={() =>
                  alert_message({
                    type: "success",
                    message: "Copied published URL",
                    timeout: 2,
                  })
                }
              >
                <AntdButton
                  aria-label="Copy published URL"
                  icon={<Icon name="copy" />}
                  size="small"
                  title="Copy published URL"
                  type="text"
                />
              </CopyToClipboard>
            </Space>
          </Alert>
        ) : null}
        <Space>
          <AntdButton onClick={cancel_action}>Close</AntdButton>
          <AntdButton
            type="primary"
            disabled={!canPublish}
            loading={publishing}
            onClick={() => void savePublication()}
          >
            <Icon name="share-square" />{" "}
            {existingPublishShare ? "Update publication" : "Publish path"}
          </AntdButton>
          {existingPublishShare ? (
            <Popconfirm
              title="Unpublish this file or directory?"
              description={
                <span>
                  The share URL will stop working. Already-open viewers may keep
                  access for up to about 1 minute while authorization caches
                  expire.
                </span>
              }
              okText="Unpublish"
              okButtonProps={{ danger: true }}
              onConfirm={() => void unpublishPath()}
            >
              <AntdButton danger loading={publishing}>
                Unpublish
              </AntdButton>
            </Popconfirm>
          ) : null}
        </Space>
      </Space>
    );
  }

  function render_action_box(action: FileAction) {
    switch (action) {
      case "compress":
        return (
          <CreateArchive
            clear={clear}
            display={display}
            onUserFilesystemChange={onUserFilesystemChange}
          />
        );
      case "copy":
        return render_copy();
      case "copy_vm":
        return <VmCopy clear={clear} />;
      case "delete":
        return render_delete();
      case "download":
        return <Download clear={clear} display={display} />;
      case "rename":
        return (
          <RenameFile
            clear={clear}
            display={display}
            onUserFilesystemChange={onUserFilesystemChange}
          />
        );
      case "duplicate":
        return (
          <RenameFile
            clear={clear}
            duplicate
            display={display}
            onUserFilesystemChange={onUserFilesystemChange}
          />
        );
      case "move":
        return render_move();
      case "publish":
        return render_publish();
      default:
        return undefined;
    }
  }

  const action = file_action;
  const action_button = file_actions[action || "undefined"];
  if (action_button == undefined) {
    return <div>Undefined action</div>;
  }
  if (display === "modal") {
    return (
      <div>
        {render_action_box(action)}
        <FreshAuthModal {...freshAuthModalProps} />
      </div>
    );
  }

  return (
    <>
      <Well style={bodyStyle}>
        <Row>
          <Col
            sm={12}
            style={{
              color: UI_COLORS.secondary,
              fontWeight: "bold",
              fontSize: "15pt",
            }}
          >
            <Icon name={action_button.icon ?? "exclamation-circle"} />{" "}
            {intl.formatMessage(action_button.name)}
            <div style={{ float: "right" }}>
              <AntdButton onClick={cancel_action} type="text">
                <Icon name="times" />
              </AntdButton>
            </div>
          </Col>
          <Col sm={12}>{render_action_box(action)}</Col>
        </Row>
      </Well>
      <FreshAuthModal {...freshAuthModalProps} />
    </>
  );
}
