import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { FileArtifact, fileArtifactPreviewSupported } from "./file-artifact";
import { resetBoardFrames } from "./board-frame-host";
// The board component is loaded on demand. Loaded here, its first load doesn't
// count against a test's time to find the board, or not to find one.
import "./board-artifact";

const readFile = jest.fn();
const stat = jest.fn();
const open_file = jest.fn().mockResolvedValue(undefined);
const actions = { fs: () => ({ stat, readFile }), open_file };
let mockRole = "collaborator";
jest.mock("@cocalc/frontend/project/use-project-host-authed-url", () => ({
  useProjectHostAuthedUrl: ({ url }) => url,
}));
jest.mock("@cocalc/frontend/project/viewer-file-editor", () => ({
  viewerRawFileUrl: ({ project_id, path, viewer }) =>
    `/files/${project_id}/${path}${viewer ? "?viewer=1" : ""}`,
}));
jest.mock("@cocalc/frontend/project/context", () => ({
  useProjectContext: () => ({ actions, projectAccess: { role: mockRole } }),
}));
jest.mock("@cocalc/frontend/public-viewer/file-contents", () => ({
  __esModule: true,
  default: ({ content, fileContext, rawUrl, style, fontSize }) => (
    <div
      data-testid="preview"
      data-sanitized={String(fileContext.noSanitize === false)}
      data-raw-url={rawUrl}
      data-font-size={fontSize}
      style={style}
    >
      {content}
    </div>
  ),
}));
// Site settings a test sets; others come from the real store.
let mockCustomize: Record<string, unknown> = {};
jest.mock("@cocalc/frontend/app-framework", () => {
  const actual = jest.requireActual("@cocalc/frontend/app-framework");
  return {
    ...actual,
    useTypedRedux: (store: string, key: string) => {
      const value = actual.useTypedRedux(store, key);
      return store === "customize" && key in mockCustomize
        ? mockCustomize[key]
        : value;
    },
  };
});
const artifact: any = {
  artifact_id: "policy",
  thread_id: "thread",
  kind: "file",
  title: "Policy",
  file: { path: "/home/user/policy.md" },
};

afterEach(() => resetBoardFrames());

test("selected feedback pins original file contents across refresh", async () => {
  const onComment = jest.fn().mockResolvedValue(undefined);
  render(
    <FileArtifact
      artifact={artifact}
      historical={false}
      onComment={onComment}
    />,
  );
  const preview = await screen.findByTestId("preview");
  act(() => {
    const range = document.createRange();
    range.setStart(preview.firstChild!, 0);
    range.setEnd(preview.firstChild!, 5);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  readFile.mockResolvedValue("New contents");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(preview).toHaveTextContent("New contents"));
  fireEvent.click(screen.getByRole("button", { name: "Comment" }));
  expect(onComment).toHaveBeenCalledWith(
    expect.objectContaining({
      file: artifact.file,
      markdown: "Saved policy",
      quote: "Saved",
      thread_id: "thread",
    }),
  );
});

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = "collaborator";
  stat.mockResolvedValue({ size: 10 });
  readFile.mockResolvedValue("Saved policy");
  URL.createObjectURL = jest.fn(() => "blob:captured-image");
  URL.revokeObjectURL = jest.fn();
  global.fetch = jest.fn(async () => ({
    ok: true,
    headers: { get: () => "image/png" },
    body: {
      getReader: () => ({
        read: jest
          .fn()
          .mockResolvedValueOnce({ value: new Uint8Array([1, 2]), done: false })
          .mockResolvedValue({ done: true }),
        cancel: jest.fn(),
      }),
    },
  })) as any;
});

test("previews saved text, opens the real file, and keeps the preview mounted on refresh", async () => {
  render(<FileArtifact artifact={artifact} historical fontSize={20} />);
  const preview = await screen.findByTestId("preview");
  expect(preview).toHaveAttribute("data-font-size", "20");
  expect(preview).toHaveTextContent("Saved policy");
  expect(preview.dataset.sanitized).toBe("true");
  expect(screen.getByRole("note")).toHaveTextContent(
    "not a historical snapshot",
  );
  const open = screen.getByRole("button", { name: "Open in project" });
  open.focus();
  expect(document.activeElement).toBe(open);
  fireEvent.click(open);
  expect(open_file).toHaveBeenCalledWith({ path: artifact.file.path });
  readFile.mockResolvedValue("Updated policy");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(preview).toHaveTextContent("Updated policy"));
  expect(screen.getByTestId("preview")).toBe(preview);
});

test("does not fetch unsupported active formats or oversized files", async () => {
  const { rerender } = render(
    <FileArtifact
      artifact={{ ...artifact, file: { path: "app.html" } }}
      historical={false}
    />,
  );
  expect(screen.getByText(/Preview is not yet supported/)).toBeTruthy();
  expect(readFile).not.toHaveBeenCalled();
  stat.mockResolvedValue({ size: 2 * 1024 * 1024 });
  rerender(<FileArtifact artifact={artifact} historical={false} />);
  await screen.findByText(/File exceeds the 1 MiB preview limit/);
  expect(readFile).not.toHaveBeenCalled();
});

test.each(["x.html", "x.svg", "x.ipynb"])(
  "does not select active renderer for %s",
  async (path) => {
    expect(fileArtifactPreviewSupported(path)).toBe(false);
  },
);

test.each(["module.mjs", "legacy.cjs", "typed.mts", "typed.cts"])(
  "supports module source preview for %s",
  (path) => {
    expect(fileArtifactPreviewSupported(path)).toBe(true);
  },
);

test.each(["plot.png", "report.pdf"])(
  "supports binary %s without reading as text",
  async (path) => {
    render(
      <FileArtifact
        artifact={{ ...artifact, file: { path } }}
        historical={false}
        projectId="project"
      />,
    );
    expect(fileArtifactPreviewSupported(path)).toBe(true);
    expect(readFile).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Comment" })).toBeDisabled();
    if (path.endsWith(".pdf"))
      expect(screen.getByTestId("preview")).toHaveStyle({ height: "100%" });
    if (path.endsWith(".png")) {
      const image = await screen.findByRole("img", { name: path });
      expect(image).toHaveAttribute("src", "blob:captured-image");
      expect(image).toHaveStyle({
        maxWidth: "100%",
        maxHeight: "100%",
        objectFit: "contain",
      });
    }
  },
);

test("viewer binary URLs preserve read-only routing during refresh and file changes", async () => {
  mockRole = "viewer";
  const { rerender } = render(
    <FileArtifact
      artifact={{ ...artifact, file: { path: "plot.png" } }}
      historical
      projectId="project"
    />,
  );
  await screen.findByRole("img", { name: "plot.png" });
  expect(fetch).toHaveBeenCalledWith(
    "/files/project/plot.png?viewer=1&artifactRefresh=0",
    expect.objectContaining({
      signal: expect.anything(),
      credentials: "include",
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByRole("img", { name: "plot.png" });
  expect(fetch).toHaveBeenCalledWith(
    "/files/project/plot.png?viewer=1&artifactRefresh=1",
    expect.objectContaining({
      signal: expect.anything(),
      credentials: "include",
    }),
  );
  rerender(
    <FileArtifact
      artifact={{ ...artifact, file: { path: "report.pdf" } }}
      historical
      projectId="project"
    />,
  );
  expect(screen.getByTestId("preview")).toHaveAttribute(
    "data-raw-url",
    "/files/project/report.pdf?viewer=1&artifactRefresh=1",
  );
  expect(readFile).not.toHaveBeenCalled();
});

test("binary preview requires project identity rather than using another project's URL", () => {
  render(
    <FileArtifact
      artifact={{ ...artifact, file: { path: "plot.png" } }}
      historical
    />,
  );
  expect(screen.getByText(/Project identity is unavailable/)).toBeTruthy();
  expect(screen.queryByTestId("preview")).toBeNull();
});

test("failed refresh retains previous text and clearly marks it stale", async () => {
  render(<FileArtifact artifact={artifact} historical={false} />);
  const preview = await screen.findByTestId("preview");
  readFile.mockRejectedValueOnce(Error("File was removed"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await screen.findByText("Error: File was removed");
  expect(
    screen.getByText(/previous preview is retained and may be stale/),
  ).toBeTruthy();
  expect(screen.getByTestId("preview")).toBe(preview);
  expect(preview).toHaveTextContent("Saved policy");
});

test("large readable files explain why snapshot feedback is unavailable", async () => {
  readFile.mockResolvedValue("x".repeat(33 * 1024));
  render(
    <FileArtifact
      artifact={artifact}
      historical={false}
      onComment={jest.fn()}
    />,
  );
  await screen.findByTestId("preview");
  expect(screen.getByText(/snapshot of at most 32 KiB/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Comment" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Open in project" })).toBeEnabled();
});

test("missing initial file shows the error without displaying another path's preview", async () => {
  const { rerender } = render(
    <FileArtifact artifact={artifact} historical={false} />,
  );
  await screen.findByTestId("preview");
  stat.mockRejectedValueOnce(Error("No such file"));
  rerender(
    <FileArtifact
      artifact={{ ...artifact, file: { path: "/missing.md" } }}
      historical={false}
    />,
  );
  await screen.findByText("Error: No such file");
  expect(screen.queryByTestId("preview")).toBeNull();
  expect(screen.queryByText(/previous preview is retained/)).toBeNull();
});

test("a board waits for the site's settings and goes only where they say", async () => {
  // Before the site's settings arrive, the store holds only the public
  // defaults: a site that turned boards off, or chose its own renderer, must
  // not have the board loaded into the public frame meanwhile.
  const board: any = {
    ...artifact,
    file: { path: "/home/user/plan.board.json" },
  };
  readFile.mockResolvedValue('{"format":"sagebrush-board","version":1}');
  const view = () => <FileArtifact artifact={board} historical={false} />;
  mockCustomize = {
    _is_configured: false,
    sagebrush_origin: "https://sagebrush.space",
  };
  const { rerender } = render(view());
  expect(screen.getByText("Loading board preview...")).toBeInTheDocument();
  // Long enough for the board component to load and read the file, had it
  // been mounted.
  await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(document.querySelector("iframe")).toBeNull();
  expect(readFile).not.toHaveBeenCalled();

  // This site turned live boards off: shown as text, no frame.
  mockCustomize = { _is_configured: true, sagebrush_origin: "" };
  rerender(view());
  await screen.findByTestId("preview");
  expect(document.querySelector("iframe")).toBeNull();

  // This site uses its own renderer.
  mockCustomize = {
    _is_configured: true,
    sagebrush_origin: "https://boards.example.org",
  };
  rerender(view());
  const frame = await screen.findByTitle("Sagebrush board: plan.board.json");
  expect(
    frame
      .getAttribute("src")!
      .startsWith("https://boards.example.org/frame/board/#sb-nonce="),
  ).toBe(true);
  expect(document.querySelectorAll("iframe")).toHaveLength(1);
  mockCustomize = {};
});

test("a card whose site setting changes answers the new renderer", async () => {
  const board: any = {
    ...artifact,
    file: { path: "/home/user/plan.board.json" },
  };
  readFile.mockResolvedValue('{"format":"sagebrush-board","version":1}');
  const view = () => <FileArtifact artifact={board} historical={false} />;
  const title = "Sagebrush board: plan.board.json";
  const ready = (frame: HTMLIFrameElement) =>
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            sagebrush: "ready",
            version: 1,
            nonce: new URL(frame.src).hash.replace(/^#sb-nonce=/, ""),
          },
          source: frame.contentWindow as Window,
        }),
      );
    });
  mockCustomize = {
    _is_configured: true,
    sagebrush_origin: "https://one.example.org",
  };
  const { rerender } = render(view());
  const first = (await screen.findByTitle(title)) as HTMLIFrameElement;
  first.contentWindow!.postMessage = jest.fn();
  ready(first);
  expect(first.contentWindow!.postMessage).toHaveBeenCalledTimes(1);

  mockCustomize = {
    _is_configured: true,
    sagebrush_origin: "https://two.example.org",
  };
  rerender(view());
  // The first frame may stay alive, hidden, for its own view's return.
  const second = (await waitFor(() => {
    const f = (screen.getAllByTitle(title) as HTMLIFrameElement[]).find(
      (frame) => frame.src.startsWith("https://two.example.org/frame/board/#"),
    );
    expect(f).toBeDefined();
    return f;
  })) as HTMLIFrameElement;
  const posted = jest.fn();
  second.contentWindow!.postMessage = posted;
  ready(second);
  expect(posted).toHaveBeenCalledTimes(1);
  mockCustomize = {};
});
