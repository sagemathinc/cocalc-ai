/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ListedConversation } from "@cocalc/util/people";
import { searchConversationFile } from "./conversation-search";

const mockRipgrep = jest.fn();

jest.mock("@cocalc/frontend/app-framework", () => ({
  redux: {
    getProjectActions: () => ({
      fs: () => ({ ripgrep: (...args) => mockRipgrep(...args) }),
    }),
  },
}));
jest.mock("@cocalc/frontend/app-framework/project-runtime", () => ({
  ensureProjectReduxRuntime: async () => {},
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: { projects: { chatStoreSearch: async () => ({ hits: [] }) } },
    },
  },
}));

const conversation = {
  project_id: "p1",
  path: "/home/user/weekly.chat",
} as ListedConversation;

describe("searching one conversation", () => {
  it("says when the search was cut off", async () => {
    mockRipgrep.mockResolvedValue({ stdout: Buffer.from(""), truncated: true });
    expect(await searchConversationFile(conversation, "x")).toEqual({
      hits: [],
      truncated: true,
    });
  });

  it("is complete otherwise", async () => {
    mockRipgrep.mockResolvedValue({ stdout: Buffer.from("") });
    expect(await searchConversationFile(conversation, "x")).toEqual({
      hits: [],
      truncated: false,
    });
  });
});
