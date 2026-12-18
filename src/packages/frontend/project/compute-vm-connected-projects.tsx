/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

import { Button, Checkbox, Flex, Popover, Space, Tag, Typography } from "antd";

import { Icon, TimeAgo } from "@cocalc/frontend/components";
import type { ProjectMap } from "@cocalc/frontend/todo-types";

const { Text } = Typography;

export interface VmConnectedProject {
  project_id: string;
  title: string;
  course: boolean;
  last_active?: Date;
}

function dateValue(value: unknown): number {
  const date = value instanceof Date ? value : new Date(`${value ?? ""}`);
  const timestamp = date.valueOf();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function vmConnectedProjects(
  projectMap: ProjectMap | undefined,
  accountId: string | undefined,
): VmConnectedProject[] {
  if (!projectMap || !accountId) return [];
  const projects: VmConnectedProject[] = [];
  for (const [project_id, project] of projectMap) {
    const group = project.getIn(["users", accountId, "group"]);
    if (
      (group !== "owner" && group !== "collaborator") ||
      project.get("deleted")
    ) {
      continue;
    }
    const lastActive =
      project.getIn(["last_active", accountId]) ?? project.get("last_edited");
    projects.push({
      project_id,
      title: `${project.get("title") || "Untitled project"}`,
      course: project.get("course") != null,
      last_active: dateValue(lastActive) ? new Date(lastActive) : undefined,
    });
  }
  return projects.sort((a, b) => {
    const activity = dateValue(b.last_active) - dateValue(a.last_active);
    if (activity !== 0) return activity;
    return (
      a.title.localeCompare(b.title) || a.project_id.localeCompare(b.project_id)
    );
  });
}

export function defaultCourseConnectedProjectIds(
  projects: VmConnectedProject[],
): string[] {
  return projects
    .filter(({ course }) => course)
    .map(({ project_id }) => project_id);
}

export async function resolveCourseConnectedProjectIds({
  projects,
  getCourseInfo,
  concurrency = 8,
}: {
  projects: VmConnectedProject[];
  getCourseInfo: (projectId: string) => Promise<unknown>;
  concurrency?: number;
}): Promise<Set<string>> {
  const courseProjectIds = new Set(defaultCourseConnectedProjectIds(projects));
  const unresolved = projects.filter(({ course }) => !course);
  let index = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, concurrency), unresolved.length) },
      async () => {
        while (index < unresolved.length) {
          const project = unresolved[index++];
          try {
            if ((await getCourseInfo(project.project_id)) != null) {
              courseProjectIds.add(project.project_id);
            }
          } catch {
            // Course detection is a convenience; project access is enforced
            // independently when the user selects a project.
          }
        }
      },
    ),
  );
  return courseProjectIds;
}

/** The projects that can use the VM: each connected one as a tag removed
 * with one click, one click to connect the project used most recently, and
 * the whole list to choose from. Connecting is never final: the VM's access
 * can be changed at any time after it's created. */
export function ConnectedProjectsSelect({
  projects,
  value = [],
  onChange,
  onUserChange,
  disabled,
  id,
}: {
  /** most recently used first */
  projects: VmConnectedProject[];
  value?: string[];
  onChange?: (projectIds: string[]) => void;
  onUserChange?: () => void;
  disabled?: boolean;
  id?: string;
}) {
  const selected = new Set(value);
  const update = (next: Set<string>) => {
    onUserChange?.();
    onChange?.(
      projects.map(({ project_id }) => project_id).filter((id) => next.has(id)),
    );
  };
  const setSelected = (projectId: string, checked: boolean) => {
    const next = new Set(value);
    if (checked) next.add(projectId);
    else next.delete(projectId);
    update(next);
  };
  const connected = projects.filter(({ project_id }) =>
    selected.has(project_id),
  );
  const recent = projects[0];

  const list = (
    <div style={{ width: "min(440px, calc(100vw - 56px))" }}>
      <Flex justify="space-between" align="center" gap={12}>
        <Text type="secondary">
          Projects are listed by when you last used them. You can also add a
          public key in Advanced options.
        </Text>
        <Button
          size="small"
          disabled={disabled || connected.length === 0}
          onClick={() => update(new Set())}
        >
          Unselect all
        </Button>
      </Flex>
      <Space
        direction="vertical"
        size={4}
        style={{
          marginTop: 12,
          maxHeight: "min(420px, calc(100vh - 220px))",
          overflowY: "auto",
          width: "100%",
        }}
      >
        {projects.map((project) => (
          <Checkbox
            key={project.project_id}
            checked={selected.has(project.project_id)}
            disabled={disabled}
            onChange={(event) =>
              setSelected(project.project_id, event.target.checked)
            }
            style={{ width: "100%" }}
          >
            <Space size={6} wrap>
              <Text>{project.title}</Text>
              {project.course && <Tag color="blue">Course</Tag>}
              {project.last_active && (
                <Text type="secondary">
                  used <TimeAgo date={project.last_active} />
                </Text>
              )}
            </Space>
          </Checkbox>
        ))}
        {!projects.length && (
          <Text type="secondary">
            No projects with collaborator access are available.
          </Text>
        )}
      </Space>
    </div>
  );

  return (
    <Space id={id} direction="vertical" size={8} style={{ width: "100%" }}>
      <Text type="secondary">
        A connected project can use this VM over SSH from its terminals and
        notebooks. You can connect or disconnect projects at any time, also
        after the VM is created.
      </Text>
      {connected.length > 0 ? (
        <Flex wrap gap={6} role="list" aria-label="Connected projects">
          {connected.map((project) => (
            <Tag
              key={project.project_id}
              role="listitem"
              icon={<Icon name="project-outlined" />}
              style={{
                marginInlineEnd: 0,
                paddingBlock: 2,
                fontSize: 14,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
              }}
            >
              {project.title}
              {/* a real button, so it can be reached with the keyboard */}
              <Button
                type="text"
                size="small"
                disabled={disabled}
                aria-label={`Disconnect ${project.title}`}
                title={`Disconnect ${project.title}`}
                icon={<Icon name="times" />}
                onClick={() => setSelected(project.project_id, false)}
                style={{ height: 20, width: 20, minWidth: 20 }}
              />
            </Tag>
          ))}
        </Flex>
      ) : (
        <Text>No projects connected yet.</Text>
      )}
      <Flex wrap gap={8}>
        {recent != null && !selected.has(recent.project_id) && (
          <Button
            type="primary"
            ghost
            disabled={disabled}
            icon={<Icon name="plus" />}
            onClick={() => setSelected(recent.project_id, true)}
          >
            Connect {recent.title}
          </Button>
        )}
        {projects.length > 1 || connected.length > 0 ? (
          <Popover
            trigger="click"
            placement="bottomLeft"
            title="Projects connected to this VM"
            content={list}
          >
            <Button disabled={disabled}>
              {connected.length > 0
                ? "Add or remove projects..."
                : "Choose projects..."}
            </Button>
          </Popover>
        ) : null}
      </Flex>
    </Space>
  );
}
