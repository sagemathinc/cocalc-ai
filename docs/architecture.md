# CoCalc Architecture (Current Draft)

> Updated to reflect the new project-host model (Dec 2025). This is a working draft; keep it in sync with the code.

At a glance: The control hub handles auth/config and keeps project placement in Postgres, then routes both conat and HTTP/WS traffic directly to the project\-host that owns a project. Each project\-host combines file\-server, project\-runner, HTTP/WS proxy, conat with persistence, sshpiperd and a local btrfs volume with per\-project subvolumes, quotas, snapshots, and backups \(rustic\). Projects run in podman with overlayfs uppers stored inside the project, so user changes are captured in snapshots/backups and survive moves. Moves use rustic backup/restore with destination staging before installing restored files; there is no host\-to\-host SSH path for moves. Installation is not an atomic swap of the whole project tree.

---

## Goals & Non-Goals

**Goals**

- Fast, durable per-project storage with clear quotas.
- Projects are self-contained on a project-host: file server + runner + proxies together.
- First-class snapshots and backups; predictable moves between hosts.
- Low-latency UX by routing directly to the host that owns the project.

**Non-Goals**

- Centralized file server as single bottleneck (replaced by many project-hosts).
- Per-user UID isolation inside projects (containers + quotas instead).
- Perfect cross-host dedup; backups/moves are host-scoped and routed.

---

## High-Level Components

1. **Control Hub (master)**

- Auth/billing/config and the source of project placement metadata (Postgres).
- Runs conat for control-plane RPC (project-host registry, project start/stop/move, backups).
- Proxies HTTP to project-hosts for project-facing URLs; routes conat subjects to the right host.
- Maintains `projects` rows (host_id, host info, rootfs_image, quotas, move_status) and `project_hosts` registry.
- Internally the “hub” is a pool of Node.js hub/server processes plus the shared Postgres database; hub processes are elastic/ephemeral, Postgres is the durable source of truth.

2. **Project Hosts**

- Combined file-server + project-runner + proxies on a btrfs volume.
- SQLite state per host: projects table (ports, users, image, quotas, auth keys), sshpiperd keys, backup jobs.
- Services:
  - File server (btrfs operations, quotas, snapshots, backups).
  - Project runner (podman) with overlayfs rootfs per image.
  - HTTP proxy (to project containers) and SSH ingress via sshpiperd.
  - Conat server for project services (fs, terminal, etc.).
- Backups: rustic repo configured by the hub; hosted mode now uses region buckets on R2 with DB-assigned shared repos.

3. **Projects (containers)**

- Podman container per project with overlayfs upperdir in `.local/share/overlay/` keyed by image.
- Ports: internal HTTP proxy on 80; SSH on per-project port.
- RootFS image: the current `rootfs_image` or resolved binding/default is cached and preflighted on the host before runtime bootstrap.
- Persist store: project data/kv streams live inside the project at `.local/share/cocalc/persist` in the standard project-host bootstrap configuration.

4. **Proxies**

- HTTP: master proxies `/PROJECT/port/<p>/...` to the owning host; project-host proxies to container:80 with `prependPath:false`.
- SSH: sshpiperd on each host terminates SSH and forwards to the project sshd (user-level).

---

## Diagram (request/compute/data)

```mermaid
flowchart TD
  Browser["Browser / client"]
  Hub["Control Hub<br/>(auth, Postgres, conat, HTTP proxy)"]
  Host["Project Host<br/>(sqlite, conat server)"]
  FS["File Server<br/>(btrfs, quotas, snapshots, backups)"]
  Runner["Project Runner<br/>(podman, overlayfs upper)"]
  Proxy["Host Proxies<br/>HTTP/ws + sshpiperd"]
  Repo["Rustic Repo<br/>(R2/S3/disk)"]

  Browser -->|conat + HTTP| Hub
  Hub -->|route project| Host
  Hub -->|registry / placement| Repo

  Host --> Proxy
  Proxy --> Runner
  Proxy --> FS

  FS --> Repo
  Repo --> FS
```

---

## Conat topology (multiple networks)

- Central **control conat network** runs in the hub tier for control\-plane subjects \(project\-host registry, start/stop/move/backup RPCs\).
- Each **project\-host runs its own conat server** for project data\-plane subjects \(fs, terminal, editor sync, etc.\) scoped to its projects. This includes its own persistence layer for TimeTravel edit history.
- Participants hold multiple connections:
  - **Hub**: connected to the central network to talk to all hosts; may open host data\-plane connections when proxying certain operations.
  - **Project\-host**: connected to the central network \(register, receive control RPCs\) and runs its own conat server for project traffic.
  - **Clients \(browser/CLI\)**: primarily connect to the host’s conat server for project traffic; the hub can proxy WebSocket/conat if direct access is not possible.
- Conat client routing \(routeSubject\) dispatches `project-<id>` subjects to the correct host conat connection; other subjects stay on the central network.
- For browser calls using `hub.projects.*` that must execute on project-host, frontend also uses an explicit routing whitelist in
  `src/packages/frontend/conat/client.ts` (`PROJECT_HOST_ROUTED_HUB_METHODS`). Add new host-routed methods there.

```mermaid
flowchart TB
  subgraph Central["Central conat network (hub)"]
    Hub["Hub processes"]
  end

  subgraph HostA["Project-Host A conat"]
    AServer["Host A conat server"]
  end
  subgraph HostB["Project-Host B conat"]
    BServer["Host B conat server"]
  end

  Client["Browser/CLI"]

  Client <-- project subjects --> AServer
  Client <-- project subjects --> BServer
  Client <-- billing/auth/config --> Hub
  Hub <-- control-plane --> AServer
  Hub <-- control-plane --> BServer
  Hub <---> Central
  AServer <---> Central
  BServer <---> Central
```

---

## Storage & Quotas (per project-host)

- Each project lives in a btrfs subvolume `project-<project_id>` on the host mount.
- Quotas via qgroups on the live subvolume; snapshots live under `.snapshots` and are accounted in the same quota policy (live + snapshots).
- Scratch/overlay: `.local/share/overlay/` upperdirs are inside the project and included in quotas/snapshots/backups.
- Project persistence is inside the project tree at `.local/share/cocalc/persist` and is included in backups and moves. `COCALC_SYNC_PROJECTS` controls its physical location; custom layouts need a matching backup plan.
- Optional compression/dedup (e.g., zstd, bees) per host.

---

## Snapshots

- RO snapshots under `project-.../.snapshots`. Automatic + user-named; host enforces retention and quota locally.
- Browsed/restored on the current host. Existing Btrfs snapshot history is not transferred by backup-based moves: Rustic backups exclude `.snapshots`. The restored project files and collaboration history move; the old host's snapshot collection does not.

## Backups

- Taken from a RO snapshot + persist dir; stored in a rustic repo selected by the hub (shared per-region repo on cocalc.ai, configurable elsewhere).
- Restores can target any host; archived projects may exist only as backups.
- Scheduling: daily per active project (host-side) plus user-triggered; one at a time per project.

## Moves (host ↔ host)

- Orchestrated by the control hub via LRO (`project-move`).
- Flow:
  - When the source is available and provisioned, stop the project and take a final Rustic backup. An offline-source move uses an existing backup; it cannot capture later source changes.
  - Restore into destination staging before installing the restored files. Installation uses separate moves, not an atomic swap of the whole project tree.
  - Start the project on the destination.
  - Cleanup source data after destination start succeeds (or defer cleanup if the source is offline).
- Post-move: host_id updated in Postgres; backups remain in the repo; snapshots are not transferred directly. This is the default destination-start flow; see [project moves](./project-move.md) for offline and placement-only cases.

---

## Data Flows (common)

**Start project**

- Hub loads project metadata (`rootfs_image`, run_quota, users, host_id/host), resolving an empty image from the current RootFS binding or the default.
- If no placement, hub picks an active host and asks it to create/start the project.
- Host resolves the image, writes sqlite row, ensures ports/quotas/authorized_keys, prepares the cached RootFS, starts the podman container, and lets first-start runtime bootstrap finish `user`/`sudo`/CA-cert setup before dropping privileges.

**User access**

- Browser connects via master; conat subjects routed to the owning host. Project HTTP/WS goes from the browser directly to the host's connect URL, then to the container; a host marked `local_proxy` is reached through the hub's own origin instead.
- SSH goes through host sshpiperd to project sshd; authorized keys merged from master + project files + managed key.

**Backup**

- Host snapshots project, runs rustic on snapshot + persist dir, records job state; hub API lists/starts/restores.

**Move**

- Hub enqueues move; the worker drives stop + backup, destination restore, and start. Cleanup of source data happens after the destination start succeeds.

---

## Policies & Safety

- Hard quotas via qgroups; ENOSPC scoped to the project subvolume.
- Overlay upperdirs are part of the project footprint (snapshots/backups include them).
- Restore staging prevents half-restored projects after crashes; progress is visible via LRO streams.
- Restart-safe orchestration: hub state in Postgres; workers use `FOR UPDATE SKIP LOCKED`; progress/status surfaced to UI.

---

## Open Items (ongoing)

- Image policy and error-reporting refinements. Managed RootFS releases already provide a non-OCI artifact path; arbitrary local-directory input is a separate question.
- Tunable snapshot/backup retention; pruning policies per host/project.
- Stronger story for untrusted hosts (per-bucket backups, limited key distribution).
- Observability: richer progress metrics for moves/backups; host health surfacing.
