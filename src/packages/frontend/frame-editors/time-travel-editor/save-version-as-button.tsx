/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// "Save This Version As…": write the displayed version to a new file in the
// same project, e.g., to print or download a file exactly as it was.

import type { InputRef } from "antd";
import { Button, Input, Modal, message } from "antd";
import { useId, useRef, useState } from "react";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import type { Document } from "@cocalc/sync/editor/generic/types";
import { Icon, Tooltip } from "@cocalc/frontend/components";
import { KeyboardBoundary } from "@cocalc/frontend/keyboard/boundary";
import { getProjectHomeDirectory } from "@cocalc/frontend/project/home-directory";
import {
  defaultSaveVersionAsInput,
  resolveSaveVersionAsPath,
  saveVersionAs,
  SaveVersionAsNotSavedError,
  SaveVersionAsTargetExistsError,
} from "./save-version-as";

interface Props {
  project_id: string;
  docpath: string;
  version: number | string | undefined;
  // wall time (ms) of the displayed version, used for the default file name
  versionTime?: number;
  doc: () => Document | undefined;
}

export function SaveVersionAs({
  project_id,
  docpath,
  version,
  versionTime,
  doc,
}: Props) {
  const [open, setOpen] = useState<boolean>(false);
  const [target, setTarget] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<InputRef>(null);
  // whether the name field was used since the dialog was last opened
  const usedRef = useRef<boolean>(false);
  const id = useId();
  const inputId = `${id}-path`;
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;

  const show = () => {
    setTarget(
      defaultSaveVersionAsInput({
        docpath,
        time: versionTime ?? Date.now(),
        home: getProjectHomeDirectory(project_id),
      }),
    );
    setError("");
    usedRef.current = false;
    setOpen(true);
  };

  const close = () => {
    if (saving) return;
    setOpen(false);
    buttonRef.current?.focus();
  };

  const markUsed = () => {
    usedRef.current = true;
  };

  const showError = (err: string) => {
    setError(err);
    inputRef.current?.focus();
  };

  const save = async () => {
    if (saving) return;
    const resolved = resolveSaveVersionAsPath({
      input: target,
      docpath,
      home: getProjectHomeDirectory(project_id),
    });
    if (resolved.error != null) {
      showError(resolved.error);
      return;
    }
    const d = doc();
    if (d == null) {
      showError("This version is not loaded yet. Try again in a moment.");
      return;
    }
    setError("");
    setSaving(true);
    try {
      await saveVersionAs({
        project_id,
        docpath,
        target: resolved.path,
        doc: d,
      });
      setSaving(false);
      setOpen(false);
      message.success(`Saved version as ${resolved.path}`);
    } catch (err) {
      setSaving(false);
      if (err instanceof SaveVersionAsTargetExistsError) {
        showError(`${err.message} Choose a different name.`);
      } else if (err instanceof SaveVersionAsNotSavedError) {
        // The new notebook is open with the version but not yet on disk:
        // keep the dialog open with a persistent alert (not a toast).
        showError(err.message);
      } else {
        showError(`${err}`);
      }
    }
  };

  return (
    <>
      <Tooltip
        title={
          version == null
            ? "Select a version to save it as a new file."
            : "Save the displayed version as a new file, e.g., to print or download it. The original file is not changed."
        }
      >
        {/* a disabled button gets no pointer events, so the tooltip needs a wrapper */}
        <span style={{ display: "inline-block" }}>
          <Button
            ref={buttonRef}
            size="small"
            onClick={show}
            disabled={version == null}
          >
            <Icon name="save" /> Save This Version As…
          </Button>
        </span>
      </Tooltip>
      <Modal
        open={open}
        title="Save this version as a new file"
        okText="Save"
        confirmLoading={saving}
        onOk={() => void save()}
        onCancel={close}
        destroyOnHidden
        afterOpenChange={(visible) => {
          // This runs when the opening animation has ended. Selecting the name
          // then would make the next key replace what was already typed.
          if (visible && !usedRef.current) {
            inputRef.current?.focus({ cursor: "all" });
          }
        }}
        modalRender={(node) => <KeyboardBoundary>{node}</KeyboardBoundary>}
      >
        <label htmlFor={inputId}>New file path</label>
        <Input
          id={inputId}
          ref={inputRef}
          value={target}
          autoComplete="off"
          spellCheck={false}
          readOnly={saving}
          status={error ? "error" : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${errorId} ${helpId}` : helpId}
          onKeyDown={markUsed}
          onPointerDown={markUsed}
          onChange={(event) => {
            markUsed();
            setTarget(event.target.value);
            if (error) setError("");
          }}
          onPressEnter={() => void save()}
        />
        {error && (
          <div
            id={errorId}
            role="alert"
            style={{ color: UI_COLORS.danger, marginTop: "6px" }}
          >
            {error}
          </div>
        )}
        <div
          id={helpId}
          style={{ color: UI_COLORS.secondary, marginTop: "6px" }}
        >
          The file is created in this project and opened, so you can print,
          export or download it. The original file and its history are not
          changed.
        </div>
      </Modal>
    </>
  );
}
