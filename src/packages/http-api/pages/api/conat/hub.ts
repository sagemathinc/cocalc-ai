/*
This is a bridge to call the Conat RPC API that is offered by the hub.
This is meant to be called by account users, not projects, so the caller
must provide an account API key.
*/

import { conat } from "@cocalc/backend/conat";
import { getAccountFromApiKey } from "@cocalc/server/auth/api";
import hubBridge from "@cocalc/server/api/hub-bridge";
import getParams from "@cocalc/http-api/lib/api/get-params";
import { assertHttpHubApiKeyAllowed } from "@cocalc/server/api/http-api-key-policy";
import { listProjectSummariesForApiKey } from "@cocalc/server/conat/api/projects";
import { sendAdmissionError } from "@cocalc/http-api/lib/api/admission-error";
import { isHostMonitoringApiKeyPrincipal } from "@cocalc/server/api/api-key-scope";
import {
  apiKeyRejectedError,
  callHubWithHostMonitoringKey,
} from "@cocalc/server/api/host-monitoring-key";

export default async function handle(req, res) {
  try {
    // (the one route that accepts a host monitoring key: for its one method)
    const principal = await getAccountFromApiKey(req, {
      allowHostMonitoringKey: true,
    });
    if (!principal?.account_id) {
      throw apiKeyRejectedError();
    }
    const { name, args, timeout } = getParams(req);
    if (isHostMonitoringApiKeyPrincipal(principal)) {
      res.json(await callHubWithHostMonitoringKey({ principal, name, args }));
      return;
    }
    await assertHttpHubApiKeyAllowed({ principal, name, args });
    if (name === "projects.listProjectSummaries") {
      res.json(await listProjectSummariesForApiKey(principal, args?.[0] ?? {}));
      return;
    }
    const resp = await hubBridge({
      account_id: principal.account_id,
      name,
      args,
      timeout,
      client: conat(),
    });
    res.json(resp);
  } catch (err) {
    if (sendAdmissionError(res, err)) return;
    const code = typeof err?.code === "string" ? err.code : undefined;
    res.json({ error: err.message, ...(code ? { code } : {}) });
  }
}
