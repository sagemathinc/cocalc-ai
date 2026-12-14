import { createInterBayReleasesClient } from "./releases";
import { DataEncoding, decode, encode } from "@cocalc/conat/core/codec";

test.each(["", "bay.*", "bay.>", "bay one"])(
  "invalid releases authority subject %s",
  (bay) => {
    expect(() => createInterBayReleasesClient({} as any, bay)).toThrow(
      "Invalid bay id",
    );
  },
);

test.each(["create", "get", "list", "approve", "appendEvent"] as const)(
  "%s uses the versioned seed RPC and retains the actor and bound session",
  async (method) => {
    const fastRpcRequest = jest.fn(async () => ({
      raw: encode({ encoding: DataEncoding.MsgPack, mesg: {} }),
    }));
    const api = createInterBayReleasesClient(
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
      "bay.seed.rpc.releases.v1",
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
