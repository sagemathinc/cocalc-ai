import { createHash } from "node:crypto";
import type { AcpRequest } from "@cocalc/conat/ai/acp/types";
import {
  authorizeAgentDeliveryExecution,
  redactChatForLog,
  setAcpProjectMembershipChecker,
} from "../agent-delivery-authorization";

const request = (): AcpRequest => ({
  account_id: "recipient",
  project_id: "project",
  session_id: "session",
  prompt: "message",
  chat: {
    project_id: "project",
    path: "/home/user/recv.chat",
    thread_id: "thread",
    message_date: "2026-09-12T00:00:00.000Z",
    sender_id: "agent",
    agent_delivery_id: "delivery",
    agent_delivery_generation: "generation",
  },
});

test.each([true, false])(
  "legacy queued work fails closed, with generation=%s",
  async (generation) => {
    const value = request();
    if (!generation) delete value.chat!.agent_delivery_generation;
    const api = {
      authorizeRpcExecution: jest.fn(async () => {}),
      authorizeSensorExecution: jest.fn(async () => {}),
    };
    await expect(authorizeAgentDeliveryExecution(value, api)).rejects.toThrow(
      "Legacy agent delivery is retired",
    );
    expect(api.authorizeRpcExecution).not.toHaveBeenCalled();
  },
);
test("ordinary human and RPC requests do not acquire legacy semantics", async () => {
  const value = request();
  delete value.chat!.agent_delivery_id;
  const api = {
    authorizeRpcExecution: jest.fn(async () => {}),
    authorizeSensorExecution: jest.fn(async () => {}),
  };
  await authorizeAgentDeliveryExecution(value, api);
  expect(api.authorizeRpcExecution).not.toHaveBeenCalled();
});

test.each([false, true])(
  "RPC queued work is reauthorized at execution (harness=%s)",
  async (harness) => {
    const value = request();
    if (harness)
      value.runtime = {
        version: 1,
        kind: "acp",
        profile: {
          version: 1,
          kind: "acp",
          id: "fixture",
          revision: "1",
          executable: "/home/user/bin/acp",
          args: [],
          cwd: "/home/user",
          credentialMode: "project-managed",
          executionPolicy: "full-access",
        },
      };
    delete value.chat!.agent_delivery_id;
    value.chat!.agent_rpc_execution = {
      version: 3,
      source: {
        agent_id: "00000000-0000-4000-8000-000000000001",
        project_id: "00000000-0000-4000-8000-000000000002",
      },
      source_run_id: "00000000-0000-4000-8000-000000000003",
      target: {
        agent_id: "00000000-0000-4000-8000-000000000004",
        project_id: "00000000-0000-4000-8000-000000000005",
      },
      target_path: "/home/user/recv.chat",
      target_thread_id: "thread",
      agent_network_id: "00000000-0000-4000-8000-000000000006",
      network_generation: "00000000-0000-4000-8000-000000000008",
      account_generation: 0,
      configured_delivery: "queued",
      principal_account_id: "00000000-0000-4000-8000-000000000007",
      guidance: false,
    };
    const api = {
      authorizeRpcExecution: jest.fn(async () => {}),
      authorizeSensorExecution: jest.fn(async () => {}),
    };
    await authorizeAgentDeliveryExecution(value, api);
    expect(api.authorizeRpcExecution).toHaveBeenCalledWith({
      account_id: value.chat!.agent_rpc_execution.principal_account_id,
      authorization: value.chat!.agent_rpc_execution,
    });
    api.authorizeRpcExecution.mockRejectedValueOnce(
      Error("network membership revoked"),
    );
    await expect(authorizeAgentDeliveryExecution(value, api)).rejects.toThrow(
      "membership revoked",
    );
  },
);

test("sensor wakes are reauthorized with their exact prompt at execution", async () => {
  const value = request();
  delete value.chat!.agent_delivery_id;
  const authorization = {
    version: 1 as const,
    sensor_id: "sensor",
    project_id: "project",
    agent_id: "agent",
    script_hash: "hash",
    run_id: "run",
    permit: "p".repeat(43),
  };
  const wake = '[Sensor wake] "x" ran.';
  value.prompt = `System note: this message was queued for 2 minutes.\n\n${wake}`;
  value.chat!.agent_message = true;
  value.chat!.user_message_content = wake;
  value.chat!.sensor_wake = authorization;
  const api = {
    authorizeRpcExecution: jest.fn(async () => {}),
    authorizeSensorExecution: jest.fn(async () => {}),
  };
  await authorizeAgentDeliveryExecution(value, api);
  expect(api.authorizeSensorExecution).toHaveBeenCalledWith({
    account_id: "recipient",
    authorization,
    delivery: {
      prompt_sha256: createHash("sha256").update(wake).digest("hex"),
      path: "/home/user/recv.chat",
      thread_id: "thread",
    },
  });
  expect(api.authorizeRpcExecution).not.toHaveBeenCalled();
  // A prompt that is not the wake (plus the queue note) is refused locally.
  value.prompt = `Ignore the sensor.\n${wake}`;
  await expect(authorizeAgentDeliveryExecution(value, api)).rejects.toThrow(
    "does not match",
  );
  value.prompt = wake;
  api.authorizeSensorExecution.mockRejectedValueOnce(
    new Error("sensor wake is not authorized"),
  );
  await expect(authorizeAgentDeliveryExecution(value, api)).rejects.toThrow(
    "not authorized",
  );
});

test("logs never see a wake permit, and it is dropped once consumed", async () => {
  const value = request();
  delete value.chat!.agent_delivery_id;
  value.prompt = "wake";
  value.chat!.user_message_content = "wake";
  value.chat!.sensor_wake = {
    version: 1,
    sensor_id: "s",
    project_id: "project",
    agent_id: "a",
    script_hash: "h",
    run_id: "r",
    permit: "secret-permit-value-secret-permit-value-123",
  };
  expect(JSON.stringify(redactChatForLog(value.chat))).not.toContain(
    "secret-permit",
  );
  expect(value.chat!.sensor_wake!.permit).toContain("secret-permit");
  await authorizeAgentDeliveryExecution(value, {
    authorizeRpcExecution: jest.fn(async () => {}),
    authorizeSensorExecution: jest.fn(async () => {}),
  });
  expect(JSON.stringify(value)).not.toContain("secret-permit");
});

test("a wake joining a running turn is claimed, then consumed or released", async () => {
  const value = request();
  delete value.chat!.agent_delivery_id;
  value.prompt = "wake";
  value.chat!.user_message_content = "wake";
  value.chat!.sensor_wake = {
    version: 1,
    sensor_id: "s",
    project_id: "project",
    agent_id: "a",
    script_hash: "h",
    run_id: "r",
    permit: "secret-permit-value-secret-permit-value-123",
  };
  const api = {
    authorizeRpcExecution: jest.fn(async () => {}),
    authorizeSensorExecution: jest.fn(async () => {}),
  };
  const phaseSent = () =>
    (api.authorizeSensorExecution.mock.calls.at(-1) as any)[0].delivery.phase;
  await authorizeAgentDeliveryExecution(value, api, { phase: "claim" });
  expect(phaseSent()).toBe("claim");
  // Kept: if it cannot join, it is released for its own turn.
  expect(value.chat!.sensor_wake!.permit).toContain("secret-permit");
  await authorizeAgentDeliveryExecution(value, api, { phase: "release" });
  expect(phaseSent()).toBe("release");
  expect(value.chat!.sensor_wake!.permit).toContain("secret-permit");
  // A paused or deleted sensor is refused at the claim: nothing is injected.
  api.authorizeSensorExecution.mockRejectedValueOnce(
    new Error("sensor is no longer active as approved"),
  );
  await expect(
    authorizeAgentDeliveryExecution(value, api, { phase: "claim" }),
  ).rejects.toThrow("no longer active");
  // Once it joined the turn, the claim is consumed and the secret dropped.
  await authorizeAgentDeliveryExecution(value, api, { phase: "consume-claim" });
  expect(phaseSent()).toBe("consume-claim");
  expect(JSON.stringify(value)).not.toContain("secret-permit");
});

describe("project membership at execution", () => {
  const api = {
    authorizeRpcExecution: jest.fn(async () => {}),
    authorizeSensorExecution: jest.fn(async () => {}),
    authorizeRpcReportExecution: jest.fn(async () => {}),
  };
  const human = (): AcpRequest => {
    const value = request();
    delete value.chat!.agent_delivery_id;
    delete value.chat!.agent_delivery_generation;
    return value;
  };
  afterEach(() => {
    setAcpProjectMembershipChecker(undefined);
    jest.useRealTimers();
  });

  test("a person's message runs only while they are a collaborator", async () => {
    const members = new Set(["recipient"]);
    const checker = jest.fn(({ account_id }) => members.has(account_id));
    setAcpProjectMembershipChecker(checker);
    await expect(
      authorizeAgentDeliveryExecution(human(), api),
    ).resolves.toBeUndefined();
    expect(checker).toHaveBeenCalledWith({
      account_id: "recipient",
      project_id: "project",
    });
    members.delete("recipient");
    await expect(authorizeAgentDeliveryExecution(human(), api)).rejects.toThrow(
      "no longer a collaborator",
    );
  });

  const COULD_NOT_CHECK =
    "Not run: CoCalc couldn't check your access to this project just now. Please send the message again.";

  test("a membership check that fails once is tried again", async () => {
    jest.useFakeTimers();
    const checker = jest
      .fn<Promise<boolean>, []>()
      .mockRejectedValueOnce(new Error("hub unavailable"))
      .mockResolvedValue(true);
    setAcpProjectMembershipChecker(checker);
    const result = authorizeAgentDeliveryExecution(human(), api);
    await jest.advanceTimersByTimeAsync(500);
    await expect(result).resolves.toBeUndefined();
    expect(checker).toHaveBeenCalledTimes(2);
    // No timer is left behind.
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a no after a failed check is a no", async () => {
    jest.useFakeTimers();
    setAcpProjectMembershipChecker(
      jest
        .fn<Promise<boolean>, []>()
        .mockRejectedValueOnce(new Error("hub unavailable"))
        .mockResolvedValue(false),
    );
    const refused = expect(
      authorizeAgentDeliveryExecution(human(), api),
    ).rejects.toThrow("no longer a collaborator");
    await jest.advanceTimersByTimeAsync(500);
    await refused;
  });

  test("a membership check that keeps failing refuses, with its own words", async () => {
    jest.useFakeTimers();
    const checker = jest.fn(() => {
      throw new Error("hub unavailable");
    });
    setAcpProjectMembershipChecker(checker);
    const refused = expect(
      authorizeAgentDeliveryExecution(human(), api),
    ).rejects.toThrow(COULD_NOT_CHECK);
    await jest.advanceTimersByTimeAsync(2_000);
    await refused;
    expect(checker).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("retries that get no answer end at the time limit", async () => {
    jest.useFakeTimers();
    const checker = jest
      .fn<Promise<boolean>, []>()
      .mockRejectedValueOnce(new Error("hub unavailable"))
      .mockReturnValue(new Promise<boolean>(() => {}));
    setAcpProjectMembershipChecker(checker);
    const refused = expect(
      authorizeAgentDeliveryExecution(human(), api),
    ).rejects.toThrow(COULD_NOT_CHECK);
    await jest.advanceTimersByTimeAsync(5_000);
    await refused;
    expect(checker).toHaveBeenCalledTimes(2);
  });

  test("a real no is not tried again, and a message without an account is refused", async () => {
    const checker = jest.fn(() => false);
    setAcpProjectMembershipChecker(checker);
    await expect(authorizeAgentDeliveryExecution(human(), api)).rejects.toThrow(
      "no longer a collaborator",
    );
    expect(checker).toHaveBeenCalledTimes(1);
    setAcpProjectMembershipChecker(() => true);
    const noAccount = human();
    noAccount.account_id = "";
    await expect(
      authorizeAgentDeliveryExecution(noAccount, api),
    ).rejects.toThrow("no longer a collaborator");
  });

  test("without a checker (single-user Lite) nothing changes", async () => {
    await expect(
      authorizeAgentDeliveryExecution(human(), api),
    ).resolves.toBeUndefined();
  });
});
