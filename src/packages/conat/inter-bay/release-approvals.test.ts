import { createInterBayReleaseApprovalsClient } from "./release-approvals";
import { DataEncoding, decode, encode } from "@cocalc/conat/core/codec";

test.each(["", "bay.*", "bay.>", "bay one"])(
  "invalid release approval authority subject %s",
  (bay) => {
    expect(() => createInterBayReleaseApprovalsClient({} as any, bay)).toThrow(
      "Invalid bay id",
    );
  },
);

test.each(["create", "consume", "revoke", "get", "list"] as const)(
  "%s uses the versioned seed RPC and retains the actor and bound session",
  async (method) => {
    const fastRpcRequest = jest.fn(async () => ({
      raw: encode({ encoding: DataEncoding.MsgPack, mesg: {} }),
    }));
    const api = createInterBayReleaseApprovalsClient(
      { fastRpcRequest } as any,
      "seed",
    );
    const opts = {
      account_id: "actor",
      session_hash: "bound",
      approval_id: "approval",
      binding: {} as any,
      reason: "r",
    };
    await (api[method] as any)(opts);
    expect(fastRpcRequest).toHaveBeenCalledWith(
      "bay.seed.rpc.release-approvals.v1",
      { raw: expect.any(Uint8Array) },
      { timeout: 15000 },
    );
    expect(
      decode({
        encoding: DataEncoding.MsgPack,
        data: (fastRpcRequest.mock.calls[0] as any)[1].raw,
      }),
    ).toEqual({ name: method, args: [opts] });
  },
);
