/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Button, Popconfirm, Tag } from "antd";
import { useState } from "react";

/** Beside the message that says that an agent, whose program died, goes on by
 * itself soon: a person can stop that. */
export function WaitingResume({
  onStop,
}: {
  /** False if it isn't waiting any more. */
  onStop: () => Promise<boolean>;
}) {
  const [state, setState] = useState<"waiting" | "stopping" | "stopped">(
    "waiting",
  );
  const [error, setError] = useState("");

  const stop = async () => {
    setState("stopping");
    setError("");
    try {
      if (await onStop()) {
        setState("stopped");
        return;
      }
      setError(
        "It isn't waiting any more. If the agent is running, use Interrupt.",
      );
    } catch (err) {
      setError(`Not stopped: ${(err as Error)?.message ?? err}`);
    }
    setState("waiting");
  };

  return (
    <span
      style={{
        display: "inline-flex",
        flexWrap: "wrap",
        gap: 8,
        alignItems: "center",
        whiteSpace: "normal",
      }}
    >
      <Tag color="gold" role="status">
        {state === "stopped" ? "will not resume" : "waiting to resume"}
      </Tag>
      {state !== "stopped" ? (
        // (confirmed first, like Interrupt: a stray tap must not do it)
        <Popconfirm
          title="Stop the agent from resuming?"
          description="It stays stopped until somebody sends it a message."
          okText="Don't resume"
          cancelText="Let it resume"
          okButtonProps={{ danger: true }}
          disabled={state === "stopping"}
          onConfirm={() => void stop()}
        >
          <Button size="small" disabled={state === "stopping"}>
            {state === "stopping" ? "Stopping..." : "Stop"}
          </Button>
        </Popconfirm>
      ) : null}
      {error ? <span role="alert">{error}</span> : null}
    </span>
  );
}
