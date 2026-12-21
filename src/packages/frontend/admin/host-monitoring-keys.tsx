/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
Read-only, expiring API keys for host monitoring: who owns each, when it
expires and was last used, and a revoke button (fresh auth). Keys are minted
with the CLI (`cocalc admin api-key mint-host-monitoring`), which writes the
secret to a private file; the secret is never shown here.
*/

import { Button, Popconfirm, Space, Table, Typography } from "antd";
import { useCallback, useEffect, useState } from "react";

import {
  FreshAuthModal,
  useFreshAuthAction,
} from "@cocalc/frontend/auth/fresh-auth";
import { ErrorDisplay, TimeAgo } from "@cocalc/frontend/components";
import { webapp_client } from "@cocalc/frontend/webapp-client";
import type { HostMonitoringApiKeyInfo } from "@cocalc/conat/hub/api/system";

export function HostMonitoringKeys() {
  const [keys, setKeys] = useState<HostMonitoringApiKeyInfo[] | null>(null);
  const [error, setError] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState("");
  const { runFreshAuthAction, freshAuthModalProps } = useFreshAuthAction();

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setKeys(
        await webapp_client.conat_client.hub.system.listHostMonitoringApiKeys(
          {},
        ),
      );
    } catch (err) {
      setError(`${err}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(key_id: string) {
    setError("");
    try {
      const done = await runFreshAuthAction(async () => {
        await webapp_client.conat_client.hub.system.revokeHostMonitoringApiKey({
          key_id,
          browser_id: webapp_client.browser_id,
        });
      });
      if (done) {
        setStatus(`Revoked host monitoring key ${key_id}.`);
        await load();
      }
    } catch (err) {
      setError(`${err}`);
    }
  }

  const when = (value: string | null, never: string) =>
    value ? <TimeAgo date={value} /> : never;

  return (
    <div>
      <Typography.Paragraph>
        Read-only, expiring API keys that list hosts for monitoring (one method,
        five fields per host). Mint one with{" "}
        <code>cocalc admin api-key mint-host-monitoring</code>; its secret goes
        to a private file and is never shown here.
      </Typography.Paragraph>
      <Space style={{ marginBottom: 8 }}>
        <Button onClick={() => void load()} loading={loading}>
          Refresh
        </Button>
      </Space>
      <div role="status" aria-live="polite">
        {status}
      </div>
      {error ? (
        <ErrorDisplay error={error} onClose={() => setError("")} />
      ) : null}
      <Table<HostMonitoringApiKeyInfo>
        rowKey="key_id"
        loading={loading}
        dataSource={keys ?? []}
        pagination={false}
        locale={{ emptyText: "No host monitoring keys." }}
        columns={[
          { title: "Key id", dataIndex: "key_id", key: "key_id" },
          { title: "Name", dataIndex: "name", key: "name" },
          {
            title: "Owner",
            dataIndex: "owner_account_id",
            key: "owner_account_id",
          },
          {
            title: "Expires",
            key: "expire",
            render: (_, row) => when(row.expire, "never"),
          },
          {
            title: "Last used",
            key: "last_used",
            render: (_, row) => when(row.last_used, "not yet"),
          },
          {
            title: "Action",
            key: "action",
            render: (_, row) => (
              <Popconfirm
                title={`Revoke host monitoring key ${row.key_id}?`}
                description="Monitoring that uses it stops working at once."
                okText="Revoke"
                onConfirm={() => revoke(row.key_id)}
              >
                <Button danger aria-label={`Revoke key ${row.key_id}`}>
                  Revoke
                </Button>
              </Popconfirm>
            ),
          },
        ]}
      />
      <FreshAuthModal {...freshAuthModalProps} />
    </div>
  );
}
