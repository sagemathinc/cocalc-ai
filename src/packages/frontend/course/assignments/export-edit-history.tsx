/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { Button, Col, Row } from "antd";
import { Tip } from "@cocalc/frontend/components/tip";

export function ExportEditHistory({ onExport }: { onExport: () => void }) {
  return (
    <Row key="edit-history-export">
      <Col xs={4}>
        <Tip
          title="Export the edit history of student files"
          tip="Export the complete edit history (TimeTravel) of this assignment's files in each student's project: one JSON file per student with every change (when, by whom, and what changed) and the whole document every 100 changes, for analysis outside CoCalc. The files are written to a directory in the course-exports folder, whose index.json describes the format."
        >
          Export edit history
        </Tip>
      </Col>
      <Col xs={20}>
        <Button onClick={onExport}>
          Export edit history for this assignment
        </Button>
      </Col>
    </Row>
  );
}
