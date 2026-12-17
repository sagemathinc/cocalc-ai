/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// "Kept /home data": the account's cloud /home volumes whose VM was deleted
// with "Keep /home", and ones being deleted (unreadable already; their
// stored bytes are removed within 7 days). Deleting one asks for
// confirmation and fresh authentication.

import { Alert, Button, Modal, Table, Tag, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";
import { useCallback, useEffect, useState } from "react";
import type { ComputeCloudVolume } from "@cocalc/conat/hub/api/compute";
import { TimeAgo } from "@cocalc/frontend/components";
import { UI_COLORS } from "@cocalc/util/appearance-palette";

const { Paragraph, Text, Title } = Typography;

export const KEPT_HOME_DELETE_TEXT =
  "It becomes unreadable immediately; the stored bytes are removed within 7 days (storage lock). This can't be undone.";

export interface KeptCloudHomesApi {
  listCloudVolumes: (opts: {}) => Promise<ComputeCloudVolume[]>;
  deleteCloudVolume: (opts: {
    id: string;
    idempotency_key: string;
    browser_id?: string;
  }) => Promise<ComputeCloudVolume[]>;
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

  const load = useCallback(async () => {
    try {
      setVolumes(await api.listCloudVolumes({}));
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
      if (next) setVolumes(next);
      setNotice(`${volumeLabel(v)} is deleted: it is unreadable now.`);
    } catch (err) {
      setError(`${err}`);
    } finally {
      setDeleting(undefined);
    }
  };

  const confirmDelete = (v: ComputeCloudVolume) =>
    Modal.confirm({
      title: `Delete the kept ${volumeLabel(v)}?`,
      content: KEPT_HOME_DELETE_TEXT,
      okText: "Delete /home data",
      okButtonProps: { danger: true },
      onOk: () => remove(v),
    });

  if (!volumes.length && !error) return null;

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
      title: "Status",
      key: "status",
      render: (_, v) =>
        v.state === "deleting" ? (
          <Text style={{ color: UI_COLORS.secondary }}>
            Deleted: unreadable; stored bytes removed within 7 days
            {v.cleanup_waiting ? " (waiting for the storage lock)" : ""}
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
          <Button
            danger
            size="small"
            loading={deleting === v.id}
            onClick={() => confirmDelete(v)}
            aria-label={`Delete the kept ${volumeLabel(v)}`}
          >
            Delete
          </Button>
        ) : null,
    },
  ];

  return (
    <section aria-labelledby="kept-cloud-home-title" style={{ marginTop: 28 }}>
      <Title level={4} id="kept-cloud-home-title" style={{ marginBottom: 4 }}>
        Kept /home data
      </Title>
      <Paragraph style={{ color: UI_COLORS.secondary }}>
        /home of deleted VMs that you chose to keep in cloud storage.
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
