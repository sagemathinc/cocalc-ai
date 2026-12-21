/** @jest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import { useLatestRequest } from "./use-latest-request";

// Mirrors the Students panel: every trigger fetches, and only the latest
// request may set what is shown.
function Harness({ fetch }: { fetch: () => Promise<string> }) {
  const [shown, setShown] = useState("none");
  const requests = useLatestRequest();
  const refresh = async () => {
    const request = requests.begin();
    const value = await fetch();
    if (requests.isLatest(request)) setShown(value);
  };
  return (
    <>
      <button onClick={() => void refresh()}>refresh</button>
      <div>shown: {shown}</div>
    </>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

it("an older, slower response never overwrites a newer one", async () => {
  const older = deferred<string>();
  const newer = deferred<string>();
  const fetch = jest
    .fn()
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(newer.promise);
  render(<Harness fetch={fetch} />);
  act(() => screen.getByText("refresh").click());
  act(() => screen.getByText("refresh").click());
  await act(async () => newer.resolve("paid"));
  expect(screen.getByText("shown: paid")).toBeTruthy();
  await act(async () => older.resolve("must pay"));
  expect(screen.getByText("shown: paid")).toBeTruthy();
});
