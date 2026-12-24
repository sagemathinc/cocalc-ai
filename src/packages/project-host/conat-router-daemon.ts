/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import { setConatPassword } from "@cocalc/backend/data";
import { connect } from "@cocalc/conat/core/client";
import { inboxPrefix } from "@cocalc/conat/names";
import { getOrCreateProjectHostConatPassword } from "./local-conat-password";
import { resolveProjectHostId } from "./host-id";
import { startStandaloneProjectHostConatRouter } from "./conat-router";
import { startConatRouterTrafficMetricsLoop } from "./conat-router-metrics";
import { startEventLoopStallMonitor } from "./event-loop-stalls";
import {
  startProcessResourceLogger,
  toMB,
  unsentFields,
} from "./process-resources";
import { getProjectHostMasterConatToken } from "./master-conat-token";
import { resolveProjectHostPreferredMasterConatServer } from "./master-conat-server";
import { setMasterConatClient } from "./master-status";
import { wireSystemApi } from "./hub/system";
import { wireNotificationsApi } from "./hub/notifications";
import { startConatRouterManagedEgressLoop } from "./conat-router-egress";
import { getProjectHostManagedEgressMode } from "./managed-egress-runtime";
import { configureProjectHostServiceAdmissionDenialRecorder } from "./hub/service-admission-denials";
import { startProjectHostConatAdmissionSettingsRefresh } from "./hub/admission-settings";

const logger = getLogger("project-host:conat-router-daemon");

export interface ProjectHostConatRouterDaemonContext {
  host: string;
  port: number;
}

function connectMasterClient({ hostId }: { hostId: string }) {
  const address =
    `${resolveProjectHostPreferredMasterConatServer() ?? ""}`.trim();
  if (!address) {
    logger.warn(
      "starting conat router daemon without master client; managed egress metering will be unavailable",
    );
    return;
  }
  const client = connect({
    address,
    inboxPrefix: inboxPrefix({ host_id: hostId }),
    noCache: true,
    auth: (cb) => {
      const token = getProjectHostMasterConatToken();
      if (`${token ?? ""}`.trim()) {
        cb({ bearer: token });
      } else {
        cb({});
      }
    },
  });
  setMasterConatClient(client);
  configureProjectHostServiceAdmissionDenialRecorder();
  wireSystemApi();
  wireNotificationsApi();
  startProjectHostConatAdmissionSettingsRefresh();
  return client;
}

export async function main(): Promise<ProjectHostConatRouterDaemonContext> {
  const stopEventLoopStallMonitor = startEventLoopStallMonitor({
    loggerName: "project-host:conat-router-daemon:event-loop-stalls",
    label: "project-host conat router daemon",
  });
  const hostId = resolveProjectHostId();
  logger.info("project-host conat router managed egress config", {
    mode: getProjectHostManagedEgressMode(),
    has_master_conat_server: Boolean(
      `${resolveProjectHostPreferredMasterConatServer() ?? ""}`.trim(),
    ),
    provider:
      `${process.env.COCALC_PROJECT_HOST_CLOUD_PROVIDER ?? process.env.PROJECT_HOST_CLOUD_PROVIDER ?? ""}`.trim() ||
      undefined,
  });
  const systemAccountPassword = getOrCreateProjectHostConatPassword();
  setConatPassword(systemAccountPassword);
  const masterClient = connectMasterClient({ hostId });
  const {
    host,
    port,
    httpServer,
    conatServer,
    ingressHttpServer,
    directHttpsServer,
    closeApiRelay,
  } = await startStandaloneProjectHostConatRouter({
    hostId,
    systemAccountPassword,
    masterClient,
  });
  const localSystemClient = conatServer.client({
    systemAccountPassword,
  });
  const stopTrafficMetricsLoop = startConatRouterTrafficMetricsLoop({
    conatServer,
    systemClient: localSystemClient,
  });
  const stopManagedEgressLoop = startConatRouterManagedEgressLoop({
    conatServer,
    systemClient: localSystemClient,
  });
  const stopProcessResourceLogger = startProcessResourceLogger({
    name: "conat-router",
    counts: () => {
      const { connections, largestBytes } = conatServer.getUnsentCounts();
      return {
        connections,
        ...unsentFields(conatServer),
        largest_unsent_mb: toMB(largestBytes),
      };
    },
  });
  logger.info("project-host conat router daemon ready", {
    hostId,
    host,
    port,
    address: conatServer.address(),
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    closeApiRelay();
    try {
      await conatServer.close();
    } finally {
      stopTrafficMetricsLoop();
      stopManagedEgressLoop();
      stopEventLoopStallMonitor();
      stopProcessResourceLogger();
      setMasterConatClient(undefined);
      try {
        localSystemClient?.close?.();
      } catch {
        // ignore close errors
      }
      try {
        masterClient?.close();
      } catch {
        // ignore close errors
      }
      if (ingressHttpServer) {
        await new Promise<void>((resolve) => {
          ingressHttpServer.close(() => resolve());
        });
      }
      if (directHttpsServer) {
        await new Promise<void>((resolve) => {
          directHttpsServer.close(() => resolve());
        });
      }
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
    }
  };
  const closeWithSignal = (signal: string) => {
    logger.info("stopping project-host conat router daemon", { signal });
    void close()
      .then(() => {
        process.exit(0);
      })
      .catch((err) => {
        logger.warn("failed stopping project-host conat router daemon", {
          signal,
          err: `${err}`,
        });
        process.exit(1);
      });
  };
  process.once("exit", () => {
    void close();
  });
  ["SIGINT", "SIGTERM", "SIGQUIT"].forEach((sig) =>
    process.once(sig, () => closeWithSignal(sig)),
  );

  return { host, port };
}

if (require.main === module) {
  main().catch((err) => {
    logger.error("project-host conat router daemon failed", err);
    process.exit(1);
  });
}
