/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
The notebook's file changed on disk since this notebook last loaded or saved
it (another program wrote it: Sagebrush, JupyterLab, a terminal), so the
notebook was not saved over it.  The user chooses: overwrite the file, reload
it (dropping the unsaved changes here), save these changes as a copy, or
cancel (nothing is saved until the conflict is resolved).
*/

import { Alert, Button, Modal, Space } from "antd";
import { useRef, useState } from "react";
import { KeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import type {
  IpynbSaveConflictChoice,
  JupyterActions,
} from "./browser-actions";

interface Props {
  actions: JupyterActions;
  // undefined: no conflict (the dialog is closed, and focus goes back)
  conflict?: { dismissed?: boolean };
}

export function IpynbSaveConflict({ actions, conflict }: Props) {
  const [pending, setPending] = useState<IpynbSaveConflictChoice | null>(null);
  const [error, setError] = useState<string>("");
  // one choice at a time: Escape or a second click while one runs does nothing
  const busy = useRef(false);

  const choose = async (choice: IpynbSaveConflictChoice) => {
    if (busy.current) return;
    busy.current = true;
    setPending(choice);
    setError("");
    try {
      await actions.resolveIpynbSaveConflict(choice);
    } catch (err) {
      setError(`${err}`);
    } finally {
      busy.current = false;
      setPending(null);
    }
  };

  if (conflict?.dismissed) {
    return (
      <Alert
        type="warning"
        showIcon
        banner
        message="Not saved: this notebook's file changed on disk."
        action={
          <Button
            size="small"
            onClick={() => actions.reopenIpynbSaveConflict()}
          >
            Resolve…
          </Button>
        }
      />
    );
  }

  return (
    <Modal
      open={conflict != null}
      title="This notebook changed on disk"
      onCancel={() => choose("cancel")}
      maskClosable={false}
      closable={pending == null}
      keyboard={pending == null}
      modalRender={(node) => <KeyboardBoundary>{node}</KeyboardBoundary>}
      footer={
        <Space wrap>
          <Button disabled={pending != null} onClick={() => choose("cancel")}>
            Cancel
          </Button>
          <Button
            loading={pending == "reload"}
            disabled={pending != null}
            onClick={() => choose("reload")}
          >
            Reload
          </Button>
          <Button
            loading={pending == "copy"}
            disabled={pending != null}
            onClick={() => choose("copy")}
          >
            Save as copy
          </Button>
          <Button
            danger
            loading={pending == "overwrite"}
            disabled={pending != null}
            onClick={() => choose("overwrite")}
          >
            Overwrite
          </Button>
        </Space>
      }
    >
      <p>
        Another program changed this notebook's file since you opened or last
        saved it, so your changes were not saved over it.
      </p>
      <ul>
        <li>
          <strong>Overwrite</strong>: replace the file with your version (the
          other changes are lost).
        </li>
        <li>
          <strong>Reload</strong>: load the file as it is now (your unsaved
          changes here are lost).
        </li>
        <li>
          <strong>Save as copy</strong>: save your version as a new notebook
          next to it, then load the file as it is now.
        </li>
        <li>
          <strong>Cancel</strong>: keep editing; nothing is saved until you
          choose.
        </li>
      </ul>
      {error ? (
        <Alert type="error" showIcon role="alert" message={error} />
      ) : null}
    </Modal>
  );
}
