// Real-browser test of HTML output (html-output.tsx) in a trusted notebook:
// faithful HTML renders inline and sanitized; styled or active HTML renders
// in an opaque frame that sizes to its content, follows the app's theme and
// table style (with the content's own CSS winning), and can't reach the app.
// Run from the frontend package:
//   CHROMIUM_PATH=/usr/bin/chromium node jupyter/output-messages/html-output.browser-test.mjs
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { bundleFrontend } from "../../test/browser-bundle.mjs";

const app = await bundleFrontend(`
  import { useState } from "react";
  import { createRoot } from "react-dom/client";
  import { fromJS } from "immutable";
  import { CellOutputMessages } from "./jupyter/output-messages/message";
  import { appearanceStyleSheet } from "@cocalc/util/appearance-palette";
  import "./jupyter/output-messages/mime-types/init-frontend";
  import { sanitizedHtmlIsFaithful } from "./jupyter/output-messages/html-fidelity";
  import { INLINE, FRAMED } from "./jupyter/output-messages/html-fidelity.test.cases";
  import exportToHTML from "./jupyter/nbviewer/export";
  window.__classify = () => ({
    inline: INLINE.filter(([, h]) => !sanitizedHtmlIsFaithful(h)).map(([n]) => n),
    framed: FRAMED.filter(([, h]) => sanitizedHtmlIsFaithful(h)).map(([n]) => n),
  });
  window.__export = (html) =>
    exportToHTML({
      title: "t",
      cocalcJupyter: {
        cellList: ["a"],
        cells: { a: { id: "a", cell_type: "code", input: "x", output: { 0: { data: { "text/html": html } } } } },
        kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
      },
    });
  function App() {
    const [output, setOutput] = useState(fromJS({}));
    window.__setOutput = (o) => setOutput(fromJS(o));
    return <div id="cell" style={{ fontFamily: "monospace", fontSize: "17px" }}><CellOutputMessages output={output} trust /></div>;
  }
  const sheet = document.createElement("style");
  sheet.textContent = appearanceStyleSheet();
  document.head.append(sheet);
  createRoot(document.getElementById("root")).render(<App />);
`);

const server = createServer((req, res) => {
  if (req.url === "/app.js") {
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.end(app);
  } else {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(
      `<!doctype html><html><head><title>app</title></head><body><div id="root"></div><div id="app-secret">secret</div><script src="/app.js"></script></body></html>`,
    );
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const html = (value) => ({
  output_type: "display_data",
  data: { "text/html": value },
});

const rows = Array.from(
  { length: 30 },
  (_, i) => `<tr><th>${i}</th><td>${i * i}</td></tr>`,
).join("");
// The shape of pandas' DataFrame._repr_html_().
const DATAFRAME = `<div><style scoped>.dataframe tbody td { color: rgb(1, 2, 3); }</style><table border="1" class="dataframe"><thead><tr><th></th><th>a</th></tr></thead><tbody>${rows}</tbody></table></div>`;
const ESCAPE = `<p id="escape">x</p><script>
  var r = {};
  try { r.parentDom = parent.document.getElementById("app-secret").textContent; } catch (e) { r.parentDom = "blocked"; }
  try { parent.document.title = "pwned"; r.title = "changed"; } catch (e) { r.title = "blocked"; }
  try { r.cookie = document.cookie; } catch (e) { r.cookie = "blocked"; }
  r.origin = self.origin;
  document.getElementById("escape").textContent = JSON.stringify(r);
</script>`;

// Structural tokens inside a script string (review of #19): nothing may be
// inserted there.
const TOKEN = (token) => `<div id=x>before</div><script>
  var marker = ${JSON.stringify(token)};
  document.getElementById("x").textContent = "ran";
</script>`;

let browser;
try {
  browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.CHROMIUM_PATH ?? "/usr/local/bin/chromium-browser",
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(origin);
  await page
    .waitForFunction(() => typeof window.__setOutput === "function", null, {
      timeout: 15000,
    })
    .catch((e) => {
      throw Error(`app did not start: ${errors.join(" | ") || e.message}`);
    });

  await page.evaluate((o) => window.__setOutput(o), {
    0: html('<b id="inline" class="ant-btn" style="color:red">inline</b>x'),
    1: html('<b class="ant-btn" data-x="1">plain</b>'),
    2: html(DATAFRAME),
    3: html(ESCAPE),
    4: html(TOKEN("<head>")),
    5: html(TOKEN("</body>")),
    6: html(
      '<head><script type="math/tex">x^2</script></head><body><p>head-math-body</p></body>',
    ),
  });

  // 1. Faithful HTML is inline and sanitized (class and id dropped), even in
  // a trusted notebook.
  const plain = page.locator("#cell b", { hasText: "plain" });
  await plain.waitFor();
  assert.deepEqual(
    await plain.evaluate((b) => b.getAttributeNames()),
    [],
    "inline output is sanitized",
  );
  assert.equal(
    await page.locator("#cell b", { hasText: "inline" }).count(),
    0,
    "styled output is not inline",
  );

  // 2. Styled and active output are framed, opaque.
  const frames = page.locator("#cell iframe");
  await page.waitForFunction(
    () => document.querySelectorAll("#cell iframe").length === 5,
  );
  for (let i = 0; i < 5; i++) {
    assert.equal(
      await frames.nth(i).getAttribute("sandbox"),
      "allow-forms allow-scripts allow-presentation",
    );
  }
  // (a frame's first, empty document is "complete" too: wait for the output)
  const frame = async (i, selector) => {
    const f = await (await frames.nth(i).elementHandle()).contentFrame();
    await f.waitForFunction(
      (selector) =>
        document.readyState === "complete" &&
        document.querySelector(selector) != null,
      selector,
      { timeout: 15000 },
    );
    return f;
  };
  const styled = await frame(0, "#inline");
  assert.equal(
    await styled.evaluate(
      () => getComputedStyle(document.getElementById("inline")).color,
    ),
    "rgb(255, 0, 0)",
    "the frame keeps the output's style",
  );

  // 3. The frame sizes to its content (beyond the 320px default), and ends
  // at its final height.
  const table = await frame(1, "table.dataframe");
  const fits = async () => {
    const content = await table.evaluate(
      () => document.documentElement.scrollHeight,
    );
    const height = await frames
      .nth(1)
      .evaluate((e) => e.getBoundingClientRect().height);
    return {
      content,
      height,
      ok: content > 400 && Math.abs(height - content) <= 16,
    };
  };
  let size = await fits();
  for (let i = 0; i < 50 && !size.ok; i++) {
    await page.waitForTimeout(100);
    size = await fits();
  }
  assert.ok(
    size.ok,
    `frame height ${size.height} fits content ${size.content}`,
  );
  assert.equal(
    await frames.nth(1).evaluate((e) => e.contentDocument),
    null,
    "opaque",
  );

  // 4. The notebook's table style, with the content's own CSS winning.
  // the notebook's table margin (jupyter.css), which authored CSS overrides
  const margins = await table.evaluate(() => {
    const style = document.createElement("style");
    style.textContent = ".authored { margin-top: 3px }";
    document.head.append(style);
    const authored = document.createElement("table");
    authored.className = "authored";
    document.body.append(authored);
    const r = {
      base: getComputedStyle(document.querySelector("table.dataframe"))
        .marginTop,
      authored: getComputedStyle(authored).marginTop,
    };
    authored.remove();
    style.remove();
    return r;
  });
  assert.deepEqual(margins, { base: "17px", authored: "3px" });

  const cellStyle = await table.evaluate(() => {
    const td = document.querySelector("tbody td");
    const cs = getComputedStyle(td);
    return {
      border: cs.borderTopStyle,
      align: cs.textAlign,
      color: cs.color,
      font: getComputedStyle(document.documentElement).fontFamily,
      size: getComputedStyle(document.documentElement).fontSize,
    };
  });
  assert.deepEqual(cellStyle, {
    border: "none",
    align: "right",
    color: "rgb(1, 2, 3)",
    font: "monospace",
    size: "17px",
  });

  // 5. Theme: the frame follows the app's light/dark palette.
  for (const theme of ["dark", "light"]) {
    await page.evaluate(
      (t) => document.documentElement.setAttribute("data-cocalc-theme", t),
      theme,
    );
    const expected = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.color = "var(--cocalc-ui-text)";
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    await table.waitForFunction(
      (e) => getComputedStyle(document.documentElement).color === e,
      expected,
      { timeout: 5000 },
    );
    assert.equal(
      await table.evaluate(() => document.documentElement.style.colorScheme),
      theme,
    );
  }

  // 6. Isolation from the app.
  const escape = await frame(2, "#escape");
  await escape.waitForFunction(() =>
    document.getElementById("escape")?.textContent.startsWith("{"),
  );
  assert.deepEqual(
    JSON.parse(
      await escape.evaluate(
        () => document.getElementById("escape").textContent,
      ),
    ),
    {
      parentDom: "blocked",
      title: "blocked",
      cookie: "blocked",
      origin: "null",
    },
  );
  assert.equal(await page.title(), "app");

  // Inline math from a head is typeset, inline (not in a frame).
  await page.waitForFunction(() =>
    [...document.querySelectorAll("#cell p")].some(
      (p) => p.textContent === "head-math-body",
    ),
  );
  assert.ok(
    (await page.locator("#cell .katex").count()) >= 1,
    "head math typeset in the page",
  );

  // 7. Script content containing "<head>" or "</body>" runs intact.
  for (const i of [3, 4]) {
    const f = await frame(i, "#x");
    await f.waitForFunction(
      () => document.getElementById("x")?.textContent === "ran",
      null,
      { timeout: 5000 },
    );
    assert.doesNotMatch(
      await f.evaluate(() => document.body.innerText),
      /marker/,
      "no script text leaked into the page",
    );
  }

  // 8. The classifier gives the same answers with the browser's parser as in
  // the Jest (Node parser) tests.
  assert.deepEqual(await page.evaluate(() => window.__classify()), {
    inline: [],
    framed: [],
  });

  // 8b. Content sized by the frame itself (height:100%, 100vh, with or
  // without other content) settles instead of growing the frame forever,
  // while content that really grows is still followed.
  const frameHeights = async () =>
    await page.evaluate(() =>
      [...document.querySelectorAll("#cell iframe")].map((f) =>
        Math.round(f.getBoundingClientRect().height),
      ),
    );
  await page.evaluate((o) => window.__setOutput(o), {});
  await page.evaluate((o) => window.__setOutput(o), {
    0: html(
      '<style>html,body{height:100%}</style><div style="height:100%">fills</div><script>1</script>',
    ),
    // (not text: its height changes when the theme's font arrives)
    1: html(
      '<div style="height:60px">above</div><div style="height:100vh">vh</div><script>1</script>',
    ),
    // The 100vh box comes once the frame fits the 200px above it: together
    // they are higher than 500px while the frame is still lower.
    2: html(
      '<div style="height:200px">above</div><div id="late"></div><script>var t = setInterval(function () { if (innerHeight < 200 || innerHeight > 220) return; clearInterval(t); document.getElementById("late").style.height = "100vh"; }, 50);</script>',
    ),
    3: html(
      '<div id="grow" style="height:100px">grows</div><script>var n = 0; var t = setInterval(function () { document.getElementById("grow").style.height = (100 + 200 * ++n) + "px"; if (n === 3) clearInterval(t); }, 300);</script>',
    ),
  });
  await page.waitForFunction(
    () => document.querySelectorAll("#cell iframe").length === 4,
  );
  await page.waitForTimeout(2500);
  const settled = await frameHeights();
  await page.waitForTimeout(1500);
  const later = await frameHeights();
  assert.deepEqual(later, settled, `frames settled (${settled} -> ${later})`);
  // (Such content has no height of its own: it gets 500px.)
  assert.ok(
    later.slice(0, 3).every((h) => h >= 500 && h <= 520),
    `frame-sized content gets a fixed height (${later})`,
  );
  assert.ok(
    Math.abs(later[3] - 700) <= 16,
    `growing content is followed (${later[3]})`,
  );

  // 9. Static export: an isolated output's frame is sized by the exported
  // document itself.
  const exported = await page.evaluate(() =>
    window.__export(
      '<div style="height:700px">tall</div><script>window.PLOTLYENV = {};</script>',
    ),
  );
  // Load it from a URL, not with setContent: a sandboxed frame navigating
  // inside an about:blank page (no site) hits a fatal CHECK in Chromium 155
  // (SiteInstanceImpl::GetCompatibleSandboxedSiteInstance, has_site_), which
  // kills the whole browser.  The exported document's CDN links are aborted.
  const exportUrl = "http://export.test/";
  const doc = await browser.newPage();
  await doc.route("**/*", (route) =>
    route.request().url() === exportUrl
      ? route.fulfill({ contentType: "text/html", body: exported })
      : route.abort(),
  );
  await doc.goto(exportUrl, { waitUntil: "domcontentloaded" });
  await doc.waitForFunction(
    () => {
      const h = document
        .querySelector("iframe")
        ?.getBoundingClientRect().height;
      return h != null && h > 650;
    },
    null,
    { timeout: 10000 },
  );
  await doc.close();

  assert.deepEqual(errors, []);
  console.log("html-output browser test: ok");
} finally {
  await browser?.close();
  server.close();
}
