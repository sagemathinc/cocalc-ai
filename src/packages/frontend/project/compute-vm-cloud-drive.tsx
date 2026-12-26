/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Choosing where a new VM keeps /home/user, and what its owner is told about a cloud drive
// before they create or delete a VM that has one.

import { Alert, Flex, Form, Input, Modal, Radio, Typography } from "antd";
import type {
  ComputeCatalog,
  ComputeCloudHomeOffer,
  ComputeVm,
} from "@cocalc/conat/hub/api/compute";
import { useState } from "react";
import type { VmCreateCliValues } from "./compute-vms-cli";

const { Text } = Typography;

/** The offer, if a VM like this one can have it. */
export function cloudDriveOffer(
  catalog: ComputeCatalog,
  {
    provider,
    operating_system,
    funding_source,
  }: Pick<
    VmCreateCliValues,
    "provider" | "operating_system" | "funding_source"
  >,
): ComputeCloudHomeOffer | undefined {
  const offer = catalog.cloud_home;
  return offer?.providers.includes(provider) &&
    operating_system === "linux" &&
    !funding_source
    ? offer
    : undefined;
}

/** What can't be combined with a cloud drive is left out. */
export function withCloudDrive<T extends Partial<VmCreateCliValues>>(
  values: T,
): T {
  return values.cloud_home
    ? {
        ...values,
        home_volume: undefined,
        create_home_volume: false,
        pricing_model: "on_demand",
        allow_on_demand_fallback: false,
        ttl_minutes: null,
      }
    : values;
}

export type HomeKind = "cloud" | "volume" | "disk";

const price = (usd: string) => `$${Number(usd)}/GB per month`;

export function HomeChoice({
  offer,
  value,
  onChange,
}: {
  offer: ComputeCloudHomeOffer;
  value: HomeKind;
  onChange: (value: HomeKind) => void;
}) {
  return (
    <Form.Item
      label={
        <span id="vm-home-choice">
          Keep the files in <Text code>/home/user</Text> on
        </span>
      }
      style={{ marginBottom: value === "volume" ? 8 : 16 }}
    >
      <Radio.Group
        aria-labelledby="vm-home-choice"
        value={value}
        onChange={({ target }) => onChange(target.value)}
      >
        <Flex vertical gap={4}>
          <Radio value="cloud">
            A cloud drive (recommended): {price(offer.usd_per_gb_month)}, only
            for what is stored
          </Radio>
          <Radio value="volume">
            A persistent disk of its own: a fixed size, charged in full
          </Radio>
          <Radio value="disk">
            The VM&apos;s boot disk: charged in full until you delete the VM
          </Radio>
        </Flex>
      </Radio.Group>
      {value === "cloud" && <CloudDriveTerms offer={offer} />}
    </Form.Item>
  );
}

function CloudDriveTerms({ offer }: { offer: ComputeCloudHomeOffer }) {
  return (
    <Alert
      showIcon
      type="info"
      title={
        <>
          Only <Text code>/home/user</Text> survives when this VM stops
        </>
      }
      description={
        <ul style={{ margin: 0, paddingInlineStart: 18 }}>
          <li>
            Everything else on the VM is deleted at each stop: what you
            installed with <Text code>apt</Text> or as root, Docker images, and
            files in other folders. Keep environments (uv, conda, npm) in{" "}
            <Text code>/home/user</Text>.
          </li>
          <li>
            CoCalc saves <Text code>/home/user</Text> every 15 minutes and once
            more when the VM stops. A stopped VM costs nothing but its drive.
          </li>
          <li>
            Each start copies all files to a new server first, so a large{" "}
            <Text code>/home/user</Text> takes longer to start. It can hold up
            to {Math.round(offer.max_gb)} GB, and has to fit on the VM&apos;s
            disk.
          </li>
          <li>
            You pay for what is stored: your files, compressed, and their
            earlier saves that are kept. This goes on while the VM is stopped,
            until you delete the VM.
          </li>
        </ul>
      }
      style={{ marginTop: 8 }}
    />
  );
}

export const CLOUD_DRIVE_STOPPED_NOTE =
  "While this VM is stopped, only its cloud drive is charged, for what is stored.";

/** One line for the last look at a new VM. */
export const cloudDriveSummary = (offer: ComputeCloudHomeOffer) =>
  `cloud drive (${price(offer.usd_per_gb_month)}). Nothing outside /home/user survives a stop.`;

export const hasCloudDrive = (vm: Pick<ComputeVm, "metadata">) =>
  vm.metadata?.cloud_home === true;

/** Deleting a VM that has one: its files can't be brought back, so its name is asked
 * for. */
export function DeleteWithCloudDrive({
  vm,
  onDelete,
  onClose,
}: {
  vm: ComputeVm;
  onDelete: (vm: ComputeVm) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [deleting, setDeleting] = useState(false);
  return (
    <Modal
      open
      title={`Delete ${vm.name} and all its files?`}
      okText="Delete VM and files"
      okButtonProps={{ danger: true, disabled: name.trim() !== vm.name }}
      confirmLoading={deleting}
      onCancel={onClose}
      onOk={async () => {
        setDeleting(true);
        await onDelete(vm);
        onClose();
      }}
    >
      <Alert
        showIcon
        type="warning"
        title="This also deletes its cloud drive"
        description={
          <>
            All files in <Text code>/home/user</Text> and all their earlier
            saves are deleted for good. To keep them, stop the VM instead: then
            you pay only for the drive. Files in your CoCalc project are not
            deleted.
          </>
        }
        style={{ marginBottom: 16 }}
      />
      <label>
        To confirm, enter the name of the VM, <Text strong>{vm.name}</Text>:
        <Input
          autoFocus
          value={name}
          onChange={({ target }) => setName(target.value)}
          style={{ marginTop: 4 }}
        />
      </label>
    </Modal>
  );
}
