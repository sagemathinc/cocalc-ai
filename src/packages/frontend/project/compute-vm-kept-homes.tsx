/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// "Kept /home data": the account's cloud /home volumes whose VM was deleted
// with "Keep /home", and ones being deleted (their key is deleted already;
// their stored bytes are removed afterwards). A kept one is never
// deleted automatically: it stays, billed as storage, until its owner
// deletes it. (Renew only clears a legacy expiry.) Deleting or renewing one
// needs fresh authentication; deleting asks for confirmation (a hook-based
// modal, so it follows the app's theme).

import { Alert, Button, Modal, Space, Table, Tag, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { useCallback, useEffect, useState } from "react";
import type { ComputeCloudVolume } from "@cocalc/conat/hub/api/compute";
import { TimeAgo } from "@cocalc/frontend/components";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { CloudDriveBackupNote } from "./compute-vm-cloud-drive";

const { Paragraph, Text, Title } = Typography;

export const KEPT_HOME_DELETE_TEXT =
  "Deleting the drive is permanent: you lose access immediately. CoCalc removes its key from the live database and cleans up the stored data afterward.";

export interface KeptCloudHomesApi {
  listCloudVolumes: (opts: {
    id?: string;
    after?: string;
  }) => Promise<ComputeCloudVolume[]>;
  deleteCloudVolume: (opts: {
    id: string;
    idempotency_key: string;
    browser_id?: string;
  }) => Promise<ComputeCloudVolume[]>;
  renewCloudVolume: (opts: {
    id: string;
    idempotency_key: string;
    browser_id?: string;
  }) => Promise<ComputeCloudVolume[]>;
}

/** The expiry date, as the owner reads it (their locale, date only). */
export function keptHomeExpiryDate(value: string | Date): string {
  return new Date(value).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

const SOON_MS = 7 * 24 * 3600_000;

/** One page of listCloudVolumes is at most this many. */
const PAGE = 500;

/** Every page of the list (kept /home never expires, so it can be long). */
export async function listAllKeptCloudHomes(
  api: Pick<KeptCloudHomesApi, "listCloudVolumes">,
): Promise<ComputeCloudVolume[]> {
  const all: ComputeCloudVolume[] = [];
  const seen = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const page = await api.listCloudVolumes(after ? { after } : {});
    for (const v of page) {
      // a page that doesn't move past the previous one would loop forever
      if (seen.has(v.id)) throw Error("the list of kept /home didn't advance");
      seen.add(v.id);
    }
    all.push(...page);
    const last = page[page.length - 1];
    if (page.length < PAGE || !last?.cursor) return all;
    if (last.cursor === after)
      throw Error("the list of kept /home didn't advance");
    after = last.cursor;
  }
}

/** A mutation returns only the list's first page: the target is looked up
 * if it isn't in it (null: it is gone). */
async function mutatedVolume(
  api: Pick<KeptCloudHomesApi, "listCloudVolumes">,
  id: string,
  next: ComputeCloudVolume[],
): Promise<ComputeCloudVolume | null> {
  return (
    next.find((v) => v.id === id) ??
    (await api.listCloudVolumes({ id })).find((v) => v.id === id) ??
    null
  );
}

/** Update the volumes the first page has, and the target (dropped if it is
 * gone); keep the others. */
function mergeVolumes(
  current: ComputeCloudVolume[],
  next: ComputeCloudVolume[],
  target: { id: string; volume: ComputeCloudVolume | null },
): ComputeCloudVolume[] {
  const byId = new Map(next.map((v) => [v.id, v]));
  return current.flatMap((v) => {
    if (v.id === target.id) return target.volume ? [target.volume] : [];
    return [byId.get(v.id) ?? v];
  });
}

function volumeLabel(v: ComputeCloudVolume): string {
  const what = v.role === "home" ? "/home" : `~/${v.role}`;
  return `${what} of ${v.vm_name ?? `VM ${(v.vm_id ?? v.id).slice(0, 8)}`}`;
}

export default function KeptCloudHomes({
  api,
  browserId,
  refreshKey,
  runFreshAuthAction,
  newIdempotencyKey,
}: {
  api: KeptCloudHomesApi;
  browserId?: string;
  /** changes when the list may have changed (e.g. a VM was deleted) */
  refreshKey?: unknown;
  runFreshAuthAction: (action: () => Promise<void>) => Promise<boolean>;
  newIdempotencyKey: () => string;
}) {
  const [volumes, setVolumes] = useState<ComputeCloudVolume[]>([]);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [deleting, setDeleting] = useState<string>();
  const [renewing, setRenewing] = useState<string>();
  // not the static Modal.confirm, which ignores ConfigProvider (dark mode)
  const [modal, modalContextHolder] = Modal.useModal();

  const load = useCallback(async () => {
    try {
      setVolumes(await listAllKeptCloudHomes(api));
      setError(undefined);
    } catch (err) {
      setError(`${err}`);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const remove = async (v: ComputeCloudVolume) => {
    setError(undefined);
    setNotice(undefined);
    setDeleting(v.id);
    try {
      const idempotency_key = newIdempotencyKey();
      let next: ComputeCloudVolume[] | undefined;
      const completed = await runFreshAuthAction(async () => {
        next = await api.deleteCloudVolume({
          id: v.id,
          idempotency_key,
          browser_id: browserId,
        });
      });
      if (!completed) return;
      if (next) {
        const volume = await mutatedVolume(api, v.id, next);
        setVolumes((current) =>
          mergeVolumes(current, next!, { id: v.id, volume }),
        );
      }
      setNotice(
        `${volumeLabel(v)} is deleted: you no longer have access, and its stored data is cleaned up afterward.`,
      );
    } catch (err) {
      setError(`${err}`);
    } finally {
      setDeleting(undefined);
    }
  };

  const renew = async (v: ComputeCloudVolume) => {
    setError(undefined);
    setNotice(undefined);
    setRenewing(v.id);
    try {
      const idempotency_key = newIdempotencyKey();
      let next: ComputeCloudVolume[] | undefined;
      const completed = await runFreshAuthAction(async () => {
        next = await api.renewCloudVolume({
          id: v.id,
          idempotency_key,
          browser_id: browserId,
        });
      });
      if (!completed) return;
      const renewed = next ? await mutatedVolume(api, v.id, next) : undefined;
      if (next) {
        setVolumes((current) =>
          mergeVolumes(current, next!, { id: v.id, volume: renewed ?? null }),
        );
      }
      setNotice(
        renewed?.expires_at
          ? `${volumeLabel(v)} is kept until ${keptHomeExpiryDate(renewed.expires_at)}.`
          : `${volumeLabel(v)} is renewed.`,
      );
    } catch (err) {
      setError(`${err}`);
    } finally {
      setRenewing(undefined);
    }
  };

  const confirmDelete = (v: ComputeCloudVolume) =>
    modal.confirm({
      title: `Delete the kept ${volumeLabel(v)}?`,
      content: KEPT_HOME_DELETE_TEXT,
      okText: "Delete /home data",
      okButtonProps: { danger: true },
      onOk: () => remove(v),
    });

  // the context holder stays while a confirmation may still be closing
  if (!volumes.length && !error) return <>{modalContextHolder}</>;

  const columns: ColumnsType<ComputeCloudVolume> = [
    {
      title: "Data",
      key: "data",
      render: (_, v) => <Text>{volumeLabel(v)}</Text>,
    },
    {
      title: "Last saved",
      key: "saved",
      render: (_, v) =>
        v.last_save_at ? <TimeAgo date={v.last_save_at} /> : "never",
    },
    {
      title: "Deleted on",
      key: "expires",
      render: (_, v) => {
        if (v.state !== "kept" || !v.expires_at) return null;
        const soon = new Date(v.expires_at).valueOf() - Date.now() < SOON_MS;
        return (
          <Text
            type={soon ? "danger" : undefined}
            style={soon ? undefined : { color: UI_COLORS.secondary }}
          >
            {keptHomeExpiryDate(v.expires_at)}
            {soon ? " (soon: renew to keep it)" : ""}
          </Text>
        );
      },
    },
    {
      title: "Status",
      key: "status",
      render: (_, v) =>
        v.state === "deleting" ? (
          <Text style={{ color: UI_COLORS.secondary }}>
            Deleted: key removed; stored data being removed
            {v.cleanup_waiting ? " (cleanup will retry)" : ""}
          </Text>
        ) : (
          <Tag>Kept</Tag>
        ),
    },
    {
      title: "Actions",
      key: "actions",
      render: (_, v) =>
        v.state === "kept" ? (
          <Space size="small" wrap>
            {v.expires_at ? (
              <Button
                size="small"
                loading={renewing === v.id}
                disabled={deleting === v.id}
                onClick={() => void renew(v)}
                aria-label={`Renew the kept ${volumeLabel(v)}${v.renew_days ? ` for ${v.renew_days} days` : ""}`}
              >
                Renew
              </Button>
            ) : null}
            <Button
              danger
              size="small"
              loading={deleting === v.id}
              onClick={() => confirmDelete(v)}
              aria-label={`Delete the kept ${volumeLabel(v)}`}
            >
              Delete
            </Button>
          </Space>
        ) : null,
    },
  ];

  return (
    <section aria-labelledby="kept-cloud-home-title" style={{ marginTop: 28 }}>
      {modalContextHolder}
      <Title level={4} id="kept-cloud-home-title" style={{ marginBottom: 4 }}>
        Kept /home data
      </Title>
      <Paragraph style={{ color: UI_COLORS.secondary }}>
        /home of deleted VMs, kept in cloud storage until you delete it (it is
        never deleted automatically, and is billed as storage while kept). This
        includes the /home of VMs CoCalc deleted (an expired lease or billing).
        A kept drive can't be attached to a new VM or downloaded yet.
      </Paragraph>
      <Paragraph type="secondary">
        <CloudDriveBackupNote />
      </Paragraph>
      {error && <Alert type="error" showIcon message={error} role="alert" />}
      {notice && (
        <Alert
          type="success"
          showIcon
          message={notice}
          closable
          onClose={() => setNotice(undefined)}
        />
      )}
      <Table<ComputeCloudVolume>
        columns={columns}
        dataSource={volumes}
        pagination={false}
        rowKey="id"
        size="small"
        scroll={{ x: 600 }}
        style={{ marginTop: 12 }}
      />
    </section>
  );
}
