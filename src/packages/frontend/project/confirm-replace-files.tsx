/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Modal } from "antd";

import { path_split, plural } from "@cocalc/util/misc";

const MAX_SHOWN = 10;

// Ask before a move or rename replaces files that already exist.
export async function confirmReplaceFiles(paths: string[]): Promise<boolean> {
  const n = paths.length;
  return await new Promise<boolean>((resolve) => {
    Modal.confirm({
      title:
        n === 1
          ? `Replace the existing file "${path_split(paths[0]).tail}"?`
          : `Replace ${n} existing files?`,
      content: (
        <div>
          <ul style={{ paddingLeft: "20px", overflowWrap: "anywhere" }}>
            {paths.slice(0, MAX_SHOWN).map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
          {n > MAX_SHOWN && (
            <p>
              and {n - MAX_SHOWN} more {plural(n - MAX_SHOWN, "file")}
            </p>
          )}
          The current contents will be lost.
        </div>
      ),
      okText: "Replace",
      okButtonProps: { danger: true },
      cancelText: "Keep existing",
      autoFocusButton: "cancel",
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}
