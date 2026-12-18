/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Where a new VM's cloud /home is stored: one of the site's verified R2
// regions (catalog.cloud_home_regions), by default the one nearest the VM.
// Fixed for the volume's life, so the choice says so.

import { Alert, Form, Select, Typography } from "antd";
import {
  mapCloudRegionToR2Region,
  parseR2Region,
  R2_REGION_LABELS,
  R2_REGIONS,
  type R2Region,
} from "@cocalc/util/consts";

const NEAREST = "";

/** The options of the region choice: "nearest" first, then the verified
 * regions in the usual order. */
export function cloudHomeRegionOptions(
  regions: readonly string[],
  vmRegion: string | undefined,
): { options: { label: string; value: string }[]; nearest: R2Region } {
  const nearest = mapCloudRegionToR2Region(vmRegion);
  const usable = R2_REGIONS.filter((r) => regions.includes(r));
  return {
    nearest,
    options: [
      {
        label: `Nearest to the VM: ${R2_REGION_LABELS[nearest]}`,
        value: NEAREST,
      },
      ...usable.map((r) => ({ label: R2_REGION_LABELS[r], value: r })),
    ],
  };
}

export function CloudHomeRegionField({
  regions,
  vmRegion,
  disabled,
}: {
  /** verified regions, from the catalog */
  regions: readonly string[];
  /** the VM's provider region */
  vmRegion?: string;
  disabled?: boolean;
}) {
  const { options, nearest } = cloudHomeRegionOptions(regions, vmRegion);
  const chosen = parseR2Region(Form.useWatch("cloud_home_region"));
  const effective = chosen ?? nearest;
  const unavailable = regions.length > 0 && !regions.includes(effective);
  return (
    <>
      <Form.Item
        name="cloud_home_region"
        label="Where /home is stored"
        extra={
          <Typography.Text type="secondary">
            Your files are kept only in this region. It can't be changed later,
            even if the VM moves.
          </Typography.Text>
        }
        style={{ marginBottom: unavailable ? 8 : 16 }}
        getValueProps={(value) => ({ value: value ?? NEAREST })}
        normalize={(value) => (value === NEAREST ? undefined : value)}
      >
        <Select
          style={{ maxWidth: 360 }}
          options={options}
          disabled={disabled}
        />
      </Form.Item>
      {unavailable && (
        <Alert
          showIcon
          type="warning"
          title={`Cloud storage in ${R2_REGION_LABELS[effective]} isn't available right now`}
          description="Choose another region for /home."
          style={{ marginBottom: 12 }}
        />
      )}
    </>
  );
}
