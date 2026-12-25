/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// What was given to a connection but is not written to the network yet. It
// stays in memory, also after the request it belongs to timed out.

export interface UnsentCounts {
  packets: number;
  bytes: number;
}

// writeBuffer is that of an Engine.IO socket (client or server). What a
// WebSocket transport took from there is in the buffers of the WebSocket and
// its TCP connection until it is sent.
export function unsentCounts(
  writeBuffer: readonly { data?: any }[] | undefined,
  webSocket: { bufferedAmount?: number } | undefined,
): UnsentCounts {
  let bytes = webSocket?.bufferedAmount ?? 0;
  for (const { data } of writeBuffer ?? []) {
    bytes += data?.byteLength ?? data?.length ?? 0;
  }
  return { packets: writeBuffer?.length ?? 0, bytes };
}
