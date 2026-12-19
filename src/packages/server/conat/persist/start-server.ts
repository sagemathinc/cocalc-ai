import { fork, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import getLogger from "@cocalc/backend/logger";
import {
  installShutdownOwner,
  isShuttingDown,
  registerShutdownStep,
} from "@cocalc/conat/process-shutdown";
import type { PersistMaintenanceWorkerEvent } from "@cocalc/conat/persist/maintenance/protocol";
import type { PersistMaintenanceCoordinator } from "@cocalc/backend/conat/persist-maintenance/coordinator";

const logger = getLogger("server:conat:persist");

const children = new Map<string, ChildProcess>();
let shuttingDown = false;
// How long a terminating hub waits for its persist children to exit.
const CHILD_EXIT_GRACE_MS = 10_000;
let lifecycleHandlersInstalled = false;

export function getForkedPersistServerCount(): number {
  return children.size;
}

function installLifecycleHandlers() {
  if (lifecycleHandlersInstalled) {
    return;
  }
  lifecycleHandlersInstalled = true;

  process.once("exit", close);
  // A step of the process's shutdown (process-shutdown.ts), which ends the
  // process once all its steps ended: the children are told to stop by
  // SIGTERM (whatever the signal: their own persist flush handles TERM)
  // and get to close their sqlite files, for at most CHILD_EXIT_GRACE_MS.
  // From the moment the shutdown begins, no child is restarted.
  installShutdownOwner();
  registerShutdownStep({
    name: "persist children",
    phase: "drain",
    run: async () => {
      shuttingDown = true;
      const exited = [...children.values()].map(
        (child) =>
          new Promise<void>((resolve) => {
            if (child.exitCode != null || child.signalCode != null) resolve();
            else child.once("exit", () => resolve());
          }),
      );
      for (const child of children.values()) {
        child.kill("SIGTERM");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(exited),
        new Promise((resolve) => {
          timer = setTimeout(resolve, CHILD_EXIT_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
    },
  });
}

export function createForkedPersistServer(
  id: string,
  maintenance?: PersistMaintenanceCoordinator,
) {
  logger.debug("createForkedPersistServer", { id });
  const child = fork(join(__dirname, "start-persist-node.js"), [], {
    env: { ...process.env, PERSIST_SERVER_ID: id },
  });
  children.set(id, child);
  installLifecycleHandlers();
  child.on("message", (message: PersistMaintenanceWorkerEvent) => {
    if (!maintenance || message == null) return;
    try {
      switch (message.type) {
        case "register":
          maintenance.registerWorker(message.workerId);
          child.send({ type: "registered", workerId: message.workerId });
          break;
        case "begin-open":
          maintenance.beginOpen(message.use);
          child.send({
            type: "begin-open-ack",
            requestId: message.requestId,
            ok: true,
          });
          break;
        case "open-failed":
          maintenance.openFailed(message.use);
          break;
        case "mutation":
          maintenance.mutation(message.use);
          break;
        case "closed":
          maintenance.closed(message.close);
          break;
        case "tracking-unavailable":
          maintenance.trackingUnavailable(message.workerId, message.error);
          break;
      }
    } catch (err) {
      if (message.type === "begin-open") {
        child.send({
          type: "begin-open-ack",
          requestId: message.requestId,
          ok: false,
          error: `${err}`,
        });
      }
      maintenance.trackingUnavailable(id, err);
    }
  });

  child.on("exit", (code, signal) => {
    children.delete(id);
    maintenance?.unregisterWorker(id);

    // (we're intentionally stopping everything)
    if (shuttingDown || isShuttingDown()) return;

    logger.debug(
      `WARNING: Persist server [${id}] exited (code=${code}, signal=${signal}), restarting shortly...`,
    );

    setTimeout(() => {
      // (a shutdown may have begun meanwhile)
      if (shuttingDown || isShuttingDown()) return;
      createForkedPersistServer(id, maintenance);
    }, 2000); // restart after 2 seconds
  });

  return child;
}

function close() {
  shuttingDown = true;
  for (const child of children.values()) {
    // Avoid SIGKILL; allow proper sqlite shutdown
    child.kill("SIGTERM");
  }
  children.clear();
}
