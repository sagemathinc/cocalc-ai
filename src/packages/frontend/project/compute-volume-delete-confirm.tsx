/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Deleting a home volume loses its data for good (there is no automatic
// backup), so, like other permanent deletes in CoCalc, it needs the
// volume's name typed in first.

import { Button, Input, Popconfirm, Typography } from "antd";
import { useId, useState, type ReactNode } from "react";

const { Text } = Typography;

export default function VolumeDeleteConfirm({
  name,
  disabled,
  details,
  onDelete,
}: {
  name: string;
  disabled?: boolean;
  /** shown under the warning, e.g. the volume's funding */
  details?: ReactNode;
  onDelete: () => void;
}) {
  const [typed, setTyped] = useState("");
  const id = useId();
  const confirmed = typed.trim() === name;
  return (
    <Popconfirm
      title={`Permanently delete ${name}?`}
      description={
        <div style={{ maxWidth: "min(380px, calc(100vw - 48px))" }}>
          <Text strong>
            All data on this home volume will be permanently lost. No automatic
            backup is available.
          </Text>
          {details}
          <div style={{ marginTop: 12 }}>
            <label htmlFor={id}>
              Type <Text code>{name}</Text> to confirm
            </label>
            <Input
              id={id}
              value={typed}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setTyped(e.target.value)}
              style={{ marginTop: 4 }}
            />
          </div>
        </div>
      }
      okText="Delete volume"
      okButtonProps={{ danger: true, disabled: !confirmed }}
      disabled={disabled}
      onOpenChange={(open) => {
        // a fresh confirmation every time
        if (open) setTyped("");
      }}
      onConfirm={() => {
        if (confirmed) onDelete();
      }}
    >
      <Button danger size="small" disabled={disabled}>
        Delete
      </Button>
    </Popconfirm>
  );
}
