/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// "Copy to/from VM": copy the selected files to one of the project's VMs,
// or files from a VM into the current folder. Sizes and free space are
// shown first, and the copy starts only when asked (never automatically).

import {
  Alert,
  Button,
  Input,
  Progress,
  Radio,
  Select,
  Space,
  Typography,
} from "antd";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";
import { useRedux } from "@cocalc/frontend/app-framework";
import { useProjectContext } from "@cocalc/frontend/project/context";
import {
  kernelVmAlias,
  listKernelVms,
} from "@cocalc/frontend/jupyter/remote-kernel-service";
import { human_readable_size } from "@cocalc/util/misc";
import CheckedFiles from "./checked-files";
import {
  freeBytes,
  projectPathsBytes,
  startVmCopy,
  vmCopyRsyncArgs,
  vmPathsBytes,
  type RsyncProgress,
  type VmCopyDirection,
} from "./vm-copy-service";

const { Text } = Typography;

/** Above this, the copy is worth a second thought (time, egress). */
export const LARGE_COPY_BYTES = 5 * 1024 ** 3;

type Sizes = {
  loading?: boolean;
  bytes?: number;
  free?: number;
  error?: string;
};

export default function VmCopy({ clear }: { clear: () => void }) {
  const { actions } = useProjectContext();
  const project_id = actions?.project_id ?? "";
  const checked_files = useRedux(["checked_files"], project_id);
  const current_path_abs = useRedux(["current_path_abs"], project_id);
  const selected: string[] = useMemo(
    () => (checked_files?.toArray?.() ?? []).sort(),
    [checked_files],
  );
  const id = useId();
  const [vms, setVms] = useState<ComputeVm[]>();
  const [vmId, setVmId] = useState<string>();
  const [direction, setDirection] = useState<VmCopyDirection>(
    selected.length ? "to-vm" : "from-vm",
  );
  const [remoteDir, setRemoteDir] = useState("");
  const [remotePaths, setRemotePaths] = useState("");
  const [sizes, setSizes] = useState<Sizes>({});
  const [progress, setProgress] = useState<RsyncProgress>();
  const [copying, setCopying] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; error?: string }>();
  const stopListening = useRef<(() => void) | undefined>(undefined);
  const generation = useRef(0);

  useEffect(() => {
    let active = true;
    void listKernelVms(project_id)
      .then((rows) => {
        if (!active) return;
        setVms(rows);
        setVmId(
          (current) =>
            current ??
            rows.find((vm) => vm.state === "ready")?.id ??
            rows[0]?.id,
        );
      })
      .catch(() => active && setVms([]));
    return () => {
      active = false;
      stopListening.current?.();
    };
  }, [project_id]);

  const vm = vms?.find((row) => row.id === vmId);
  const running = vm?.state === "ready";
  const sources =
    direction === "to-vm"
      ? selected
      : remotePaths
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
  const destination =
    direction === "to-vm" ? remoteDir : (current_path_abs ?? ".");

  // a new choice invalidates the sizes shown
  useEffect(() => {
    generation.current++;
    setSizes({});
    setResult(undefined);
    setProgress(undefined);
  }, [vmId, direction, remoteDir, remotePaths, selected.join("\n")]);

  async function checkSizes() {
    if (!vm || !sources.length) return;
    const current = ++generation.current;
    setSizes({ loading: true });
    try {
      const alias = kernelVmAlias(vm);
      const [bytes, free] = await Promise.all([
        direction === "to-vm"
          ? projectPathsBytes(project_id, sources)
          : vmPathsBytes(project_id, alias, sources),
        freeBytes({ project_id, direction, alias, destination }).catch(
          () => undefined,
        ),
      ]);
      if (current === generation.current) setSizes({ bytes, free });
    } catch (err) {
      if (current === generation.current)
        setSizes({ error: `${(err as Error)?.message ?? err}` });
    }
  }

  function copy() {
    if (!vm || sizes.bytes == null) return;
    setCopying(true);
    setResult(undefined);
    setProgress({ bytes: 0, percent: 0 });
    stopListening.current = startVmCopy({
      project_id,
      args: vmCopyRsyncArgs({
        direction,
        alias: kernelVmAlias(vm),
        sources,
        destination,
      }),
      onProgress: setProgress,
      onDone: (done) => {
        setCopying(false);
        setResult(done);
        if (done.ok)
          setProgress((p) => ({ ...(p ?? { bytes: 0 }), percent: 100 }));
      },
    });
  }

  const tooBig =
    sizes.bytes != null && sizes.free != null && sizes.bytes > sizes.free;

  if (vms == null)
    return <div role="status">Loading this project&apos;s VMs…</div>;
  if (!vms.length) {
    return (
      <Alert
        showIcon
        type="info"
        title="This project has no VMs"
        description="Create a VM (Hosts → Virtual Machines) or connect one of yours to this project, then copy files to and from it here."
      />
    );
  }

  return (
    <Space direction="vertical" style={{ width: "100%" }}>
      <Radio.Group
        value={direction}
        disabled={copying}
        onChange={(e) => setDirection(e.target.value)}
        aria-label="Copy direction"
        options={[
          {
            value: "to-vm",
            label: "Selected files to a VM",
            disabled: !selected.length,
          },
          { value: "from-vm", label: "From a VM into this folder" },
        ]}
      />
      <div>
        <label htmlFor={`${id}-vm`}>VM</label>
        <Select
          id={`${id}-vm`}
          style={{ display: "block", maxWidth: 420 }}
          value={vmId}
          disabled={copying}
          onChange={setVmId}
          options={vms.map((row) => ({
            value: row.id,
            label: `${row.name} · ${row.state === "ready" ? "running" : row.state}`,
          }))}
        />
        {vm && !running && (
          <Text type="warning">
            {vm.name} is not running: start it first (copying needs it running).
          </Text>
        )}
      </div>
      {direction === "to-vm" ? (
        <>
          <CheckedFiles variant="compact" maxVisible={6} />
          <div>
            <label htmlFor={`${id}-dest`}>
              Folder on the VM (relative to its home; empty: the home)
            </label>
            <Input
              id={`${id}-dest`}
              value={remoteDir}
              disabled={copying}
              placeholder="e.g. data/"
              onChange={(e) => setRemoteDir(e.target.value)}
              style={{ maxWidth: 420 }}
            />
          </div>
        </>
      ) : (
        <div>
          <label htmlFor={`${id}-remote`}>
            Paths on the VM, one per line (relative to its home)
          </label>
          <Input.TextArea
            id={`${id}-remote`}
            value={remotePaths}
            disabled={copying}
            autoSize={{ minRows: 2, maxRows: 6 }}
            placeholder={"e.g. checkpoints/final\nresults.csv"}
            onChange={(e) => setRemotePaths(e.target.value)}
            style={{ maxWidth: 520 }}
          />
          <Text type="secondary">Into this folder: {destination}</Text>
        </div>
      )}
      <div role="status" aria-live="polite">
        {sizes.loading && "Checking sizes…"}
        {sizes.bytes != null && (
          <Text>
            {human_readable_size(sizes.bytes)} to copy
            {sizes.free != null &&
              `; ${human_readable_size(sizes.free)} free at the destination`}
            .
          </Text>
        )}
      </div>
      {sizes.error && (
        <Alert
          showIcon
          type="error"
          title="Could not check sizes"
          description={sizes.error}
        />
      )}
      {tooBig && (
        <Alert
          showIcon
          type="error"
          title="Not enough free space at the destination"
        />
      )}
      {!tooBig && sizes.bytes != null && sizes.bytes > LARGE_COPY_BYTES && (
        <Alert
          showIcon
          type="warning"
          title="This is a large copy"
          description="It can take a long time, and data leaving a VM may be billed by its provider. Copy only what you need."
        />
      )}
      {progress && (
        <div>
          <Progress
            percent={progress.percent}
            status={result && !result.ok ? "exception" : undefined}
            aria-label="Copy progress"
          />
          {copying && progress.rate && (
            <Text type="secondary">
              {human_readable_size(progress.bytes)} · {progress.rate}
              {progress.eta ? ` · about ${progress.eta} left` : ""}
            </Text>
          )}
        </div>
      )}
      {result?.ok && <Alert showIcon type="success" title="Copied" />}
      {result && !result.ok && (
        <Alert
          showIcon
          type="error"
          title="The copy failed"
          description={result.error}
        />
      )}
      <Space>
        <Button
          onClick={() => void checkSizes()}
          disabled={!running || !sources.length || copying || sizes.loading}
        >
          Check sizes
        </Button>
        <Button
          type="primary"
          onClick={copy}
          disabled={!running || copying || sizes.bytes == null || tooBig}
          loading={copying}
        >
          Copy
        </Button>
        <Button onClick={clear} disabled={copying}>
          {result?.ok ? "Done" : "Cancel"}
        </Button>
      </Space>
    </Space>
  );
}
