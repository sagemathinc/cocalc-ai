import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  PUBLIC_ABOUT_HEADLINE,
  PUBLIC_TEAM_MEMBERS,
  UNPUBLISHED_TEAM_PROFILE_SLUGS,
} from "@cocalc/util/public-about-content";
import { PUBLIC_FEATURE_PAGES } from "@cocalc/util/public-feature-pages";
import {
  PUBLIC_BODY_PLACEHOLDER,
  PUBLIC_STATIC_BASE_PLACEHOLDER,
} from "@cocalc/util/public-site-metadata";
import { PUBLIC_PRODUCT_AVAILABILITY } from "@cocalc/util/public-product-availability";
import { renderPublicFooterPrerender } from "./public-prerender";
import { renderPublicShell, servePublicShell } from "./public-shell";

afterEach(() => jest.restoreAllMocks());

// Public site fixtures model Launchpad explicitly; an unset product defaults
// to Plus, whose smaller docs catalog intentionally excludes these pages.
jest.mock("@cocalc/server/launchpad/mode", () => {
  const getCocalcProduct = jest.fn(() => "launchpad");
  return {
    getCocalcProduct,
    isLaunchpadProduct: () => getCocalcProduct() === "launchpad",
  };
});

jest.mock("@cocalc/database/settings/customize", () => ({
  __esModule: true,
  default: jest.fn(async () => ({
    policy_pages: "sagemathinc",
    siteName: "CoCalc",
  })),
}));

import getCustomize from "@cocalc/database/settings/customize";

const mockedCustomize = jest.mocked(getCustomize);

jest.mock("@cocalc/database/postgres/news", () => ({
  getNewsItem: jest.fn(async (id: number) =>
    id === 42
      ? {
          id: "42",
          channel: "feature",
          date: 1750000000,
          title: "Test post",
          text: "Hello **world** body",
        }
      : null,
  ),
}));

jest.mock("@cocalc/server/rootfs/catalog", () => ({
  listVisibleRootfsImages: jest.fn(async () => ({
    version: 1,
    images: [
      {
        id: "abc123",
        slug: "ubuntu-24.04",
        label: "Ubuntu 24.04",
        image: "docker.io/library/ubuntu:24.04",
        content: { version: 1, description: "A **classic** LTS base image." },
      },
      {
        id: "no-slug-image",
        label: "No Slug",
        image: "registry.example.com/cocalc/no-slug-image",
      },
    ],
  })),
}));

import { listVisibleRootfsImages } from "@cocalc/server/rootfs/catalog";

const mockedListVisibleRootfsImages = jest.mocked(listVisibleRootfsImages);

const mockServerSettings = { site_funded_codex_enabled: true };
jest.mock("@cocalc/database/settings/server-settings", () => ({
  getServerSettings: jest.fn(async () => mockServerSettings),
}));

jest.mock("@cocalc/server/membership/tiers", () => ({
  getSeedMembershipTiers: jest.fn(async () => [
    {
      ai_limits: { units_5h: 50, units_7d: 100 },
      id: "free",
      label: "Free",
      price_monthly: "0.0000000000",
      price_yearly: "0.0000000000",
      priority: 0,
      store_description: "Explore CoCalc.",
      store_visible: true,
    },
    {
      id: "basic",
      label: "Basic",
      price_monthly: "8.0000000000",
      price_yearly: "72.0000000000",
      priority: 10,
      store_highlights: ["Network access"],
      store_visible: true,
    },
    {
      id: "course-term",
      label: "Course Term",
      price_monthly: "9.0000000000",
      price_yearly: "90.0000000000",
      priority: 5,
      store_visible: false,
    },
  ]),
}));

import { getSeedMembershipTiers } from "@cocalc/server/membership/tiers";

const mockedGetSeedMembershipTiers = jest.mocked(getSeedMembershipTiers);

// Serve a synthetic shell instead of whatever packages/static/dist currently
// holds, so these tests do not depend on the state of the last static build.
// resolveStaticPath() honors COCALC_STATIC_PATH and resolves lazily on the
// first render, so setting it here is early enough.
function shellHtml({ tokenized }: { tokenized: boolean }): string {
  const src = (file: string) =>
    tokenized ? `${PUBLIC_STATIC_BASE_PLACEHOLDER}/${file}` : file;
  return `<!doctype html><html><head><title>CoCalc</title></head><body><script defer src="${src(
    "load-abc.js",
  )}"></script><script defer src="${src(
    "public-def.js",
  )}"></script><div id="cocalc-webapp-container">${PUBLIC_BODY_PLACEHOLDER}</div></body></html>`;
}

const staticDir = mkdtempSync(join(tmpdir(), "public-shell-test-"));
writeFileSync(join(staticDir, "app.html"), "<!doctype html><html></html>");
writeFileSync(join(staticDir, "public.html"), shellHtml({ tokenized: true }));
process.env.COCALC_STATIC_PATH = staticDir;

function request(
  path: string,
  query: Record<string, string> = {},
  host = "cocalc.ai",
) {
  const search = new URLSearchParams(query).toString();
  return {
    get: (name: string) => (name.toLowerCase() === "host" ? host : undefined),
    path,
    protocol: "https",
    query,
    url: search ? `${path}?${search}` : path,
  } as any;
}

describe("public shell rendering", () => {
  it("renders crawler-visible feature content into the initial HTML", async () => {
    const { html: body, status } = await renderPublicShell(
      request("/features/jupyter-notebook"),
    );

    expect(status).toBe(200);
    expect(body).toContain('data-cocalc-public-prerender="feature"');
    expect(body).toContain("<h1>Online Jupyter Notebooks</h1>");
    expect(body).toContain("Real-time collaborative editing");
    expect(body).toContain('href="/features/terminal"');
    expect(body).not.toContain(PUBLIC_BODY_PLACEHOLDER);
  });

  it("uses the current terminal capture as the Terminal page's link preview", async () => {
    const { html, status } = await renderPublicShell(
      request("/features/terminal"),
    );

    expect(status).toBe(200);
    for (const [value, property] of [
      [
        "https://cocalc.ai/public/landing/project-terminal-20260916.jpg",
        "og:image",
      ],
      ["800", "og:image:width"],
      ["400", "og:image:height"],
    ]) {
      expect(html).toContain(
        `content="${value}" data-cocalc-public-route-meta="${property}"`,
      );
    }
  });

  it("hides the crawler fallback before deferred public scripts run", async () => {
    const { html } = await renderPublicShell(request("/"));
    const guardIndex = html.indexOf('id="cocalc-public-prerender-guard"');
    const fallbackIndex = html.indexOf('data-cocalc-public-prerender="home"');

    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(guardIndex).toBeLessThan(fallbackIndex);
    expect(html).toContain(
      "html.cocalc-public-starting [data-cocalc-public-prerender]{visibility:hidden}",
    );
    expect(html).toContain("e.classList.remove(c)},30000)");
  });

  it.each([
    ["/", "home", "Build and use software with AI."],
    ["/products", "products", "<h1>Where to run CoCalc</h1>"],
    ["/pricing", "pricing", "Hosted memberships"],
  ])(
    "renders crawler-visible landing content for %s",
    async (path, section, expectedText) => {
      const { html: body, status } = await renderPublicShell(request(path));

      expect(status).toBe(200);
      expect(body).not.toContain(PUBLIC_BODY_PLACEHOLDER);
      expect(body).toContain(`data-cocalc-public-prerender="${section}"`);
      expect(body).toContain(expectedText);
    },
  );

  it("leads the Home title and description with the tagline", async () => {
    const { html } = await renderPublicShell(request("/"));

    expect(html).toContain(
      "<title>Build and Use Software with AI | CoCalc</title>",
    );
    expect(html).toContain(
      'content="CoCalc helps people and teams build and use software with AI.',
    );
  });

  it.each([
    ["/guides", "guides", "Durable collaborative projects"],
    ["/about", "about", PUBLIC_ABOUT_HEADLINE],
    ["/about/team", "about-team", "Blaec Bejarano, CSO"],
    ["/about/team/william-stein", "about-team-member", "William Stein"],
    ["/support", "support", "Find the right next step"],
    ["/support/community", "support-community", "GitHub source code"],
  ])(
    "renders stable discovery content for %s",
    async (path, section, expectedText) => {
      const { html, status } = await renderPublicShell(request(path));

      expect(status).toBe(200);
      expect(html).not.toContain(PUBLIC_BODY_PLACEHOLDER);
      expect(html).toContain(`data-cocalc-public-prerender="${section}"`);
      expect(html).toContain(expectedText);
    },
  );

  it("uses person-specific metadata and preserves unknown-team 404s", async () => {
    const william = await renderPublicShell(
      request("/about/team/william-stein"),
    );
    expect(william.status).toBe(200);
    expect(william.html).toContain(
      "<title>William Stein, Founder and CEO | CoCalc</title>",
    );
    expect(william.html).toContain("creator of CoCalc and SageMath");

    const unknown = await renderPublicShell(
      request("/about/team/not-a-person"),
    );
    expect(unknown.status).toBe(404);
    expect(unknown.html).not.toContain(
      'data-cocalc-public-prerender="about-team-member"',
    );
  });

  it.each([
    "/auth/sign-in",
    "/auth/sign-up",
    "/auth/password-reset",
    "/invites/example-token",
    "/sso",
    "/support/new",
    "/support/tickets",
  ])("marks thin action route %s as noindex", async (path) => {
    const { html, status } = await renderPublicShell(request(path));
    expect(status).toBe(200);
    expect(html).toContain(
      'content="noindex" data-cocalc-public-route-meta="robots" name="robots"',
    );
  });

  const BRAND_CARD = "public/landing/cocalc-brand-social-20260925.png";

  it.each([
    ["/", BRAND_CARD, "1200", "630"],
    ["/features/ai", BRAND_CARD, "1200", "630"],
    ["/products", BRAND_CARD, "1200", "630"],
    ["/products/cocalc-star", BRAND_CARD, "1200", "630"],
    ["/pricing", BRAND_CARD, "1200", "630"],
    ["/docs", BRAND_CARD, "1200", "630"],
    ["/features/teaching", BRAND_CARD, "1200", "630"],
    [
      "/features/jupyter-notebook",
      "public/features/cocalc-jupyter2-20170508.png",
      "1605",
      "908",
    ],
  ])(
    "emits the link preview image and dimensions for %s",
    async (path, image, width, height) => {
      const { html, status } = await renderPublicShell(request(path));

      expect(status).toBe(200);
      expect(html).toContain(
        `content="https://cocalc.ai/${image}" data-cocalc-public-route-meta="og:image"`,
      );
      expect(html).toContain(
        `content="https://cocalc.ai/${image}" data-cocalc-public-route-meta="twitter:image"`,
      );
      expect(html).toContain(
        `content="${width}" data-cocalc-public-route-meta="og:image:width"`,
      );
      expect(html).toContain(
        `content="${height}" data-cocalc-public-route-meta="og:image:height"`,
      );
    },
  );

  // A preview image missing from the dimensions table loses its
  // og:image:width and og:image:height tags without any other sign.
  it.each(PUBLIC_FEATURE_PAGES.map((page) => page.slug))(
    "emits link preview dimensions for /features/%s",
    async (slug) => {
      const { html, status } = await renderPublicShell(
        request(`/features/${slug}`),
      );

      expect(status).toBe(200);
      expect(html).toMatch(
        /content="\d+" data-cocalc-public-route-meta="og:image:width"/,
      );
      expect(html).toMatch(
        /content="\d+" data-cocalc-public-route-meta="og:image:height"/,
      );
    },
  );

  it("gives the brand card alt text and other preview images none", async () => {
    const { html } = await renderPublicShell(request("/"));
    for (const tag of [
      'data-cocalc-public-route-meta="og:image:alt" property="og:image:alt"',
      'data-cocalc-public-route-meta="twitter:image:alt" name="twitter:image:alt"',
    ]) {
      expect(html).toContain(
        `content="CoCalc: build and use software with AI" ${tag}`,
      );
    }

    const tool = await renderPublicShell(request("/features/jupyter-notebook"));
    expect(tool.html).not.toContain("image:alt");
  });

  it("keeps the brand card and tagline title off other brands and hosts", async () => {
    const host = "compute.example.edu";
    const screenshot = `https://${host}/public/landing/project-notebook-20260916.jpg`;

    // A custom brand on its own host.
    for (const path of ["/", "/auth/sign-in", "/docs"]) {
      mockedCustomize.mockResolvedValueOnce({
        logoSquareURL: `https://${host}/logo.png`,
        policy_pages: "sagemathinc",
        siteName: "Example Research Cloud",
      } as any);
      const { html } = await renderPublicShell(request(path, {}, host));
      expect(html).toContain(
        `content="${screenshot}" data-cocalc-public-route-meta="og:image"`,
      );
      expect(html).toContain(
        'content="1050" data-cocalc-public-route-meta="og:image:width"',
      );
      expect(html).not.toContain("cocalc-brand-social");
      expect(html).not.toContain("image:alt");
      if (path === "/") {
        expect(html).toContain("<title>Example Research Cloud</title>");
      }
    }

    // The default CoCalc brand on another host: no card on its own pages.
    const { html } = await renderPublicShell(request("/docs", {}, host));
    expect(html).toContain(
      `content="${screenshot}" data-cocalc-public-route-meta="og:image"`,
    );
  });

  it("renders docs inside the container replaced by the public React app", async () => {
    const { html, status } = await renderPublicShell(
      request("/docs/projects/project-secrets", { tracking: "example" }),
    );
    expect(status).toBe(200);
    expect(html).toContain("<h1>Project secrets</h1>");
    expect(html).toContain(
      '<div id="cocalc-webapp-container"><article data-cocalc-public-prerender="docs-detail"',
    );
    expect(
      html.match(/data-cocalc-public-prerender="docs-detail"/g),
    ).toHaveLength(1);
    expect(html).not.toContain(PUBLIC_BODY_PLACEHOLDER);
    expect(html).toContain(
      'href="https://cocalc.ai/docs/projects/project-secrets" rel="canonical"',
    );
  });

  it("keeps initial docs content independent of request authentication", async () => {
    const anonymous = await renderPublicShell(request("/docs/admin/users"));
    const authenticated = await renderPublicShell({
      ...request("/docs/admin/users"),
      headers: { cookie: "session=example" },
      account_id: "example",
      is_admin: true,
    } as any);
    expect(authenticated).toEqual(anonymous);
    expect(anonymous.status).toBe(200);
    expect(anonymous.html).toContain('content="noindex"');
    expect(anonymous.html).not.toContain(
      'data-cocalc-public-prerender="docs-detail"',
    );
    expect(anonymous.html).not.toContain("<h1>Users</h1>");
  });

  it("does not expose feature-gated or other-site docs in initial HTML", async () => {
    for (const req of [
      request("/docs/projects/virtual-machines"),
      request("/docs/account/settings"),
      request("/docs/projects/rstudio-project", {}, "university.example.edu"),
    ]) {
      const { html, status } = await renderPublicShell(req);
      expect(status).toBe(200);
      expect(html).toContain('content="noindex"');
      expect(html).not.toContain('data-cocalc-public-prerender="docs-detail"');
    }
  });

  it("supports the legacy empty app container without duplicating the article", async () => {
    writeFileSync(
      join(staticDir, "public.html"),
      shellHtml({ tokenized: true }).replace(PUBLIC_BODY_PLACEHOLDER, ""),
    );
    try {
      const { html } = await renderPublicShell(
        request("/docs/collaboration/chat"),
      );
      expect(
        html.match(/data-cocalc-public-prerender="docs-detail"/g),
      ).toHaveLength(1);
      expect(html).toContain('<div id="cocalc-webapp-container"><article');
    } finally {
      writeFileSync(
        join(staticDir, "public.html"),
        shellHtml({ tokenized: true }),
      );
    }
  });

  it("canonicalizes static shell target URLs to the clean public URL", async () => {
    const { html: body, status } = await renderPublicShell(
      request("/static/public.html", {
        target: "/features/jupyter-notebook?x=1",
      }),
    );

    expect(status).toBe(200);
    expect(body).toContain(
      'href="https://cocalc.ai/features/jupyter-notebook" rel="canonical"',
    );
    expect(body).toContain(
      'data-cocalc-public-route-meta="description" name="description"',
    );
    expect(body).not.toContain(
      'href="https://cocalc.ai/static/public.html" rel="canonical"',
    );
  });

  it("emits exactly one title", async () => {
    const { html: body, status } = await renderPublicShell(request("/pricing"));

    expect(status).toBe(200);
    expect(body.match(/<title>/g)).toHaveLength(1);
  });

  it("resolves the static-base token to absolute asset URLs without a base tag", async () => {
    const { html: body } = await renderPublicShell(
      request("/docs/collaboration/chat"),
    );

    expect(body).toContain('src="/static/load-abc.js"');
    expect(body).toContain('src="/static/public-def.js"');
    expect(body).not.toContain(PUBLIC_STATIC_BASE_PLACEHOLDER);
    // A page-wide <base> tag would hijack same-page fragment links
    // (href="#..." resolving to /static/#...), so tokenized shells must
    // not get one.
    expect(body).not.toContain("<base ");
    expect(body).toContain('<meta name="cocalc-base-path" content="/">');
  });

  it("injects a base tag ahead of the scripts for legacy shells without the token", async () => {
    writeFileSync(
      join(staticDir, "public.html"),
      shellHtml({ tokenized: false }),
    );
    try {
      const { html: body } = await renderPublicShell(
        request("/docs/collaboration/chat"),
      );

      const baseIndex = body.indexOf('<base href="/static/">');
      expect(baseIndex).toBeGreaterThanOrEqual(0);
      const scriptIndex = body.indexOf("<script");
      expect(scriptIndex).toBeGreaterThan(baseIndex);
    } finally {
      writeFileSync(
        join(staticDir, "public.html"),
        shellHtml({ tokenized: true }),
      );
    }
  });

  it("does not interpret replacement patterns from request-derived values", async () => {
    const { html: body } = await renderPublicShell({
      get: (name: string) =>
        name.toLowerCase() === "host" ? "cocalc.ai$'" : undefined,
      path: "/pricing",
      protocol: "https",
      query: {},
      url: "/pricing",
    } as any);

    // With String.replace $-substitution, $' would splice the document tail
    // into the head, duplicating the webapp container div.
    expect(body.match(/cocalc-webapp-container/g)).toHaveLength(1);
    expect(body.match(/<title>/g)).toHaveLength(1);
  });

  it("resolves news posts from the database for canonical, title, summary", async () => {
    const { html: body, status } = await renderPublicShell(
      request("/news/test-post-42"),
    );

    expect(status).toBe(200);
    expect(body).toContain(
      'href="https://cocalc.ai/news/test-post-42" rel="canonical"',
    );
    expect(body).toContain("<title>Test post | CoCalc</title>");
    expect(body).toContain('content="Hello world body"');
  });

  it("permanently redirects non-canonical news detail URLs to the slug URL", async () => {
    // Mistyped or outdated slug: resolves by id, redirects to the real slug.
    const mistyped = await renderPublicShell(
      request("/news/totally-wrong-slug-42"),
    );
    expect(mistyped.redirectTo).toBe("/news/test-post-42");
    expect(mistyped.html).toContain(
      'href="https://cocalc.ai/news/test-post-42" rel="canonical"',
    );

    // Bare id URL, preserving the query string.
    const bareId = await renderPublicShell(request("/news/42", { x: "1" }));
    expect(bareId.redirectTo).toBe("/news/test-post-42?x=1");

    // The canonical URL itself serves the page.
    const canonical = await renderPublicShell(request("/news/test-post-42"));
    expect(canonical.redirectTo).toBeUndefined();
    expect(canonical.status).toBe(200);
  });

  it("serves the shown Star page and renders a hidden product's static-shell target as the products page", async () => {
    const star = await renderPublicShell(request("/products/cocalc-star"));
    expect(star.redirectTo).toBeUndefined();
    expect(star.status).toBe(200);
    expect(star.html).toContain("<h1>CoCalc Star</h1>");

    // The content router redirects a hidden product's page; for a static-shell
    // target the public app redirects, and the shell renders the page it
    // redirects to.
    const target = await renderPublicShell(
      request("/static/public.html", { target: "/products/cocalc-rocket" }),
    );
    expect(target.redirectTo).toBeUndefined();
    expect(target.status).toBe(200);
    expect(target.html).toContain(
      'href="https://cocalc.ai/products" rel="canonical"',
    );
    expect(target.html).not.toContain("<h1>CoCalc Rocket</h1>");
  });

  it("serves a hidden product's page again once its switch is on", async () => {
    jest.replaceProperty(PUBLIC_PRODUCT_AVAILABILITY, "rocket", true);
    const { html, redirectTo, status } = await renderPublicShell(
      request("/products/cocalc-rocket"),
    );
    expect(redirectTo).toBeUndefined();
    expect(status).toBe(200);
    expect(html).toContain("<title>CoCalc Rocket | CoCalc</title>");
    expect(html).toContain("<h1>CoCalc Rocket</h1>");
  });

  it("canonicalizes news history views to the current post without redirecting", async () => {
    const { html: body, redirectTo } = await renderPublicShell(
      request("/news/test-post-42/1751000000"),
    );

    expect(redirectTo).toBeUndefined();
    expect(body).toContain(
      'href="https://cocalc.ai/news/test-post-42" rel="canonical"',
    );
  });

  it("responds 404 for news ids that do not exist", async () => {
    for (const path of [
      "/news/no-such-post-99",
      // Beyond int4: must 404 without reaching the DB (would throw there)
      // and without falling back to 200 index metadata.
      "/news/foo-9999999999",
    ]) {
      const { status } = await renderPublicShell(request(path));
      expect({ path, status }).toEqual({ path, status: 404 });
    }
  });

  it("resolves rootfs detail pages from the catalog for canonical, title, summary", async () => {
    const bySlug = await renderPublicShell(request("/rootfs/ubuntu-24.04"));
    expect(bySlug.status).toBe(200);
    expect(bySlug.html).toContain(
      'href="https://cocalc.ai/rootfs/ubuntu-24.04" rel="canonical"',
    );
    expect(bySlug.html).toContain("<title>Ubuntu 24.04 | CoCalc</title>");
    expect(bySlug.html).toContain('content="A classic LTS base image."');

    // A by-id URL for an image with a slug canonicalizes to the slug URL.
    const byId = await renderPublicShell(request("/rootfs/id/abc123"));
    expect(byId.status).toBe(200);
    expect(byId.html).toContain(
      'href="https://cocalc.ai/rootfs/ubuntu-24.04" rel="canonical"',
    );

    // The bare image name is a valid by-id target as well.
    const byImageName = await renderPublicShell(
      request("/rootfs/id/no-slug-image"),
    );
    expect(byImageName.status).toBe(200);
    expect(byImageName.html).toContain(
      'href="https://cocalc.ai/rootfs/id/no-slug-image" rel="canonical"',
    );
    expect(byImageName.html).toContain("<title>No Slug | CoCalc</title>");

    // Percent-encoded targets match decoded, like the client does:
    // ubuntu%3A24.04 → ubuntu:24.04, the bare image name of the entry.
    const encoded = await renderPublicShell(
      request("/rootfs/id/ubuntu%3A24.04"),
    );
    expect(encoded.status).toBe(200);
    expect(encoded.html).toContain(
      'href="https://cocalc.ai/rootfs/ubuntu-24.04" rel="canonical"',
    );
  });

  it("responds 404 for rootfs slugs and ids that are not in the catalog", async () => {
    for (const path of [
      "/rootfs/this-does-not-exist",
      "/rootfs/id/no-such-image",
    ]) {
      const { status } = await renderPublicShell(request(path));
      expect({ path, status }).toEqual({ path, status: 404 });
    }
  });

  it("responds 503 when the rootfs catalog cannot be read", async () => {
    // Jump past the 60s anonymous-catalog TTL so this request refills the
    // cache and deterministically hits the rejected lookup.
    const future = Date.now() + 61_000;
    const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => future);
    try {
      mockedListVisibleRootfsImages.mockRejectedValueOnce(
        new Error("catalog down"),
      );
      const { status } = await renderPublicShell(
        request("/rootfs/ubuntu-24.04"),
      );
      // Neither a fabricated 200 (indexable soft-404) nor a 404 (drops real
      // pages from the index) is safe during an outage.
      expect(status).toBe(503);

      // Failures are not cached: the next request resolves normally.
      const recovered = await renderPublicShell(
        request("/rootfs/ubuntu-24.04"),
      );
      expect(recovered.status).toBe(200);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("canonicalizes duplicated marketing pages to cocalc.ai on branded hosts", async () => {
    const marketing = await renderPublicShell(
      request("/features/jupyter-notebook", {}, "university.example.edu"),
    );
    expect(marketing.html).toContain(
      'href="https://cocalc.ai/features/jupyter-notebook" rel="canonical"',
    );

    const localNews = await renderPublicShell(
      request("/news/test-post-42", {}, "university.example.edu"),
    );
    expect(localNews.html).toContain(
      'href="https://university.example.edu/news/test-post-42" rel="canonical"',
    );
  });

  it("serves restricted docs entries with 200 and a robots noindex tag", async () => {
    // Admin-visibility docs entry: not visible to anonymous crawlers, but it
    // must not 404 for entitled signed-in users (the client enforces access).
    const { html: body, status } = await renderPublicShell(
      request("/docs/admin/users"),
    );

    expect(status).toBe(200);
    expect(body).toContain(
      'content="noindex" data-cocalc-public-route-meta="robots" name="robots"',
    );

    // Publicly visible entries must not carry noindex.
    const publicPage = await renderPublicShell(
      request("/docs/collaboration/chat"),
    );
    expect(publicPage.html).not.toContain('name="robots"');
  });

  it("mirrors the policy_pages admin setting for policy routes", async () => {
    // Disabled policies: the whole section is a 404.
    mockedCustomize.mockResolvedValueOnce({ siteName: "CoCalc" } as any);
    expect((await renderPublicShell(request("/policies"))).status).toBe(404);
    mockedCustomize.mockResolvedValueOnce({ siteName: "CoCalc" } as any);
    expect((await renderPublicShell(request("/policies/privacy"))).status).toBe(
      404,
    );

    // Custom mode: configured pages exist, built-in documents do not.
    const customModeSettings = {
      imprint: "# Imprint",
      policies: "site policy text",
      policy_pages: "custom",
      siteName: "CoCalc",
    } as any;
    mockedCustomize.mockResolvedValueOnce(customModeSettings);
    const customPage = await renderPublicShell(request("/policies/policies"));
    expect(customPage.status).toBe(200);
    expect(customPage.html).toContain(
      'href="https://cocalc.ai/policies/policies" rel="canonical"',
    );
    mockedCustomize.mockResolvedValueOnce(customModeSettings);
    expect((await renderPublicShell(request("/policies/imprint"))).status).toBe(
      200,
    );
    mockedCustomize.mockResolvedValueOnce(customModeSettings);
    expect((await renderPublicShell(request("/policies/privacy"))).status).toBe(
      404,
    );

    // Custom mode without configured texts: those pages do not exist.
    mockedCustomize.mockResolvedValueOnce({
      policy_pages: "custom",
      siteName: "CoCalc",
    } as any);
    expect(
      (await renderPublicShell(request("/policies/policies"))).status,
    ).toBe(404);

    // External policies URL: index stays as a noindexed link-out stub,
    // local documents are gone.
    const externalSettings = {
      policy_pages: "sagemathinc",
      siteName: "CoCalc",
      termsOfServiceURL: "https://example.com/legal",
    } as any;
    mockedCustomize.mockResolvedValueOnce(externalSettings);
    const stub = await renderPublicShell(request("/policies"));
    expect(stub.status).toBe(200);
    expect(stub.html).toContain(
      'content="noindex" data-cocalc-public-route-meta="robots" name="robots"',
    );
    mockedCustomize.mockResolvedValueOnce(externalSettings);
    expect((await renderPublicShell(request("/policies/privacy"))).status).toBe(
      404,
    );

    // Built-in mode (the default mock): imprint/custom pages do not exist.
    expect((await renderPublicShell(request("/policies/imprint"))).status).toBe(
      404,
    );
    expect(
      (await renderPublicShell(request("/policies/policies"))).status,
    ).toBe(404);
  });

  it("responds 404 for detail slugs that are not in a registry", async () => {
    for (const path of [
      "/docs/does-not-exist",
      "/about/team/not-a-person",
      "/policies/bogus",
      "/features/no-such-feature",
    ]) {
      const { status } = await renderPublicShell(request(path));
      expect({ path, status }).toEqual({ path, status: 404 });
    }
  });

  it("responds 200 for known detail slugs", async () => {
    for (const path of [
      "/docs/collaboration/chat",
      "/about/team/blaec-bejarano",
      "/policies/privacy",
      "/features/jupyter-notebook",
      "/features/compare",
    ]) {
      const { status } = await renderPublicShell(request(path));
      expect({ path, status }).toEqual({ path, status: 200 });
    }
  });
});

import { getCocalcProduct } from "@cocalc/server/launchpad/mode";
const mockedProduct = jest.mocked(getCocalcProduct);
beforeEach(() => mockedProduct.mockReturnValue("launchpad"));

jest.mock("@cocalc/backend/base-path", () => ({
  __esModule: true,
  default: "/",
}));

// Old links to a profile that is no longer published must neither 404 nor
// serve an empty profile with a 200.
describe("unpublished team profiles", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(["/", "/prefix"])(
    "redirect permanently to the team page under %s",
    async (basePath) => {
      jest.replaceProperty(
        jest.requireMock("@cocalc/backend/base-path"),
        "default",
        basePath,
      );
      const prefix = basePath === "/" ? "" : basePath;
      for (const slug of UNPUBLISHED_TEAM_PROFILE_SLUGS) {
        for (const [req, expected] of [
          [request(`/about/team/${slug}`), `${prefix}/about/team`],
          [request(`/about/team/${slug}/`), `${prefix}/about/team`],
          [
            request(`/about/team/${slug}`, { x: "1" }),
            `${prefix}/about/team?x=1`,
          ],
          [
            request("/static/public.html", {
              target: `${prefix}/about/team/${slug}`,
            }),
            `${prefix}/about/team`,
          ],
        ] as const) {
          const { redirectTo } = await renderPublicShell(req);
          expect({ url: req.url, redirectTo }).toEqual({
            url: req.url,
            redirectTo: expected,
          });
        }
      }
      for (const path of [
        "/about/team",
        ...PUBLIC_TEAM_MEMBERS.map(({ slug }) => `/about/team/${slug}`),
      ]) {
        const { redirectTo, status } = await renderPublicShell(request(path));
        expect({ path, redirectTo, status }).toEqual({
          path,
          redirectTo: undefined,
          status: 200,
        });
      }
    },
  );

  it("answers with a cacheable 301 to the team page", async () => {
    const result = await new Promise<{
      headers: Record<string, string>;
      redirect?: [number, string];
    }>((resolve) => {
      const headers: Record<string, string> = {};
      const res: any = {
        setHeader: (name: string, value: string) => {
          headers[name.toLowerCase()] = value;
        },
        vary: (name: string) => {
          headers.vary = name;
        },
        redirect: (status: number, location: string) =>
          resolve({ headers, redirect: [status, location] }),
        status: () => res,
        type: () => res,
        send: () => resolve({ headers }),
      };
      servePublicShell(
        request(`/about/team/${UNPUBLISHED_TEAM_PROFILE_SLUGS[0]}`),
        res,
      );
    });
    expect(result.redirect).toEqual([301, "/about/team"]);
    expect(result.headers["cache-control"]).toBe("public, max-age=300");
    expect(result.headers.vary).toBe("Host");
  });
});

describe("research compute shell availability", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(["/", "/prefix", "/docs"])(
    "keeps Plus status, metadata and body consistent under %s",
    async (basePath) => {
      mockedProduct.mockReturnValue("plus");
      jest.replaceProperty(
        jest.requireMock("@cocalc/backend/base-path"),
        "default",
        basePath,
      );
      const prefix = basePath === "/" ? "" : basePath;
      for (const req of [
        request("/features/research-compute"),
        request("/static/public.html", {
          target: `${prefix}/features/research-compute`,
        }),
      ]) {
        const { html, status } = await renderPublicShell(req);
        expect(status).toBe(404);
        expect(html).not.toContain('data-cocalc-public-prerender="feature"');
        expect(html).not.toContain("Research Compute");
        expect(html).toContain(
          `href="https://cocalc.ai${prefix}/features" rel="canonical"`,
        );
      }
      for (const path of ["/features", "/features/terminal"]) {
        const { html, status } = await renderPublicShell(request(path));
        expect(status).toBe(200);
        expect(html).toContain("data-cocalc-public-prerender");
        expect(html).not.toContain("research-compute");
      }
    },
  );

  it.each(["launchpad", "rocket"] as const)(
    "retains the full research page for %s",
    async (product) => {
      mockedProduct.mockReturnValue(product);
      const { html, status } = await renderPublicShell(
        request("/features/research-compute"),
      );
      expect(status).toBe(200);
      expect(html).toContain('data-cocalc-public-prerender="feature"');
      expect(html).toContain(
        'href="https://cocalc.ai/features/research-compute" rel="canonical"',
      );
      expect(html).toContain('href="/docs/hosts/project-hosts"');
    },
  );
});

describe("pricing tiers in the initial HTML", () => {
  const BASIC_PRICE =
    "<p>Annual: $6 / month · Billed annually, saving 25%</p><p>Monthly: $8 / month · Save 25% with annual billing</p>";
  let now = Date.now();
  let nowSpy: jest.SpyInstance;

  beforeEach(() => {
    // Each test starts past the cache lifetime of the one before it.
    now += 10 * 60_000;
    nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
    mockedGetSeedMembershipTiers.mockClear();
  });

  afterEach(() => nowSpy.mockRestore());

  it("renders the store tiers from the tier data on cocalc.ai", async () => {
    const { html, status } = await renderPublicShell(request("/pricing"));

    expect(status).toBe(200);
    expect(mockedGetSeedMembershipTiers).toHaveBeenCalledWith({
      includeDisabled: false,
    });
    expect(html).toContain("<h3>Free</h3><p>Explore CoCalc.</p>");
    expect(html).toContain(
      `<h3>Basic</h3>${BASIC_PRICE}<p>An affordable paid membership for individual learning and light work.</p><ul><li>Network access</li></ul>`,
    );
    expect(html).not.toContain("Course Term");
    expect(html).toContain("Some memberships on this site include AI usage.");
  });

  it("says AI is bring-your-own while site-funded Codex is off", async () => {
    // a cached page from while it was on is not reused
    await renderPublicShell(request("/pricing"));
    mockServerSettings.site_funded_codex_enabled = false;
    try {
      const { html } = await renderPublicShell(request("/pricing"));
      expect(html).not.toContain(
        "Some memberships on this site include AI usage.",
      );
      expect(html).toContain(
        "AI in CoCalc uses your own subscription or API key",
      );
    } finally {
      mockServerSettings.site_funded_codex_enabled = true;
    }
  });

  it("reuses a successful read for a minute", async () => {
    await renderPublicShell(request("/pricing"));
    await renderPublicShell(request("/pricing"));
    expect(mockedGetSeedMembershipTiers).toHaveBeenCalledTimes(1);

    now += 61_000;
    const { html } = await renderPublicShell(request("/pricing"));
    expect(mockedGetSeedMembershipTiers).toHaveBeenCalledTimes(2);
    expect(html).toContain(BASIC_PRICE);

    for (const path of ["/", "/products", "/features/jupyter-notebook"]) {
      await renderPublicShell(request(path));
    }
    expect(mockedGetSeedMembershipTiers).toHaveBeenCalledTimes(2);
  });

  it("falls back to today's text when the tier data cannot be read", async () => {
    mockedGetSeedMembershipTiers.mockRejectedValueOnce(new Error("db down"));
    const failed = await renderPublicShell(request("/pricing"));

    expect(failed.status).toBe(200);
    expect(failed.html).toContain("appear on this page when it loads");
    expect(failed.html).not.toContain("<h3>Basic</h3>");

    // Failures are not cached: the next request reads the tiers.
    const recovered = await renderPublicShell(request("/pricing"));
    expect(recovered.html).toContain(BASIC_PRICE);
  });

  it("shares a slow fill and caches its result even after page waits expire", async () => {
    let finish!: (tiers: []) => void;
    const read = new Promise<[]>((resolve) => (finish = resolve));
    mockedGetSeedMembershipTiers.mockImplementationOnce(() => read);
    jest.useFakeTimers({ doNotFake: ["Date", "nextTick", "setImmediate"] });
    try {
      const first = renderPublicShell(request("/pricing"));
      const second = renderPublicShell(request("/pricing"));
      while (
        mockedGetSeedMembershipTiers.mock.calls.length === 0 ||
        jest.getTimerCount() < 2
      ) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await jest.advanceTimersByTimeAsync(2_000);
      expect((await first).html).toContain("appear on this page when it loads");
      expect((await second).html).toContain(
        "appear on this page when it loads",
      );
      expect(mockedGetSeedMembershipTiers).toHaveBeenCalledTimes(1);
      finish([]);
      await read;
      const filled = await renderPublicShell(request("/pricing"));
      expect(filled.html).toContain(
        "No public membership tiers are currently configured.",
      );
      expect(mockedGetSeedMembershipTiers).toHaveBeenCalledTimes(1);
    } finally {
      finish([]);
      jest.useRealTimers();
    }
  });

  it("does not serve expired prices after a failed refresh", async () => {
    expect((await renderPublicShell(request("/pricing"))).html).toContain(
      BASIC_PRICE,
    );
    now += 61_000;
    mockedGetSeedMembershipTiers.mockRejectedValueOnce(new Error("db down"));
    const failed = await renderPublicShell(request("/pricing"));
    expect(failed.html).toContain("appear on this page when it loads");
    expect(failed.html).not.toContain(BASIC_PRICE);
    expect((await renderPublicShell(request("/pricing"))).html).toContain(
      BASIC_PRICE,
    );
    expect(mockedGetSeedMembershipTiers).toHaveBeenCalledTimes(3);
  });

  it("does not hold the page for a slow read", async () => {
    let finish: (tiers: []) => void = () => undefined;
    mockedGetSeedMembershipTiers.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    jest.useFakeTimers({ doNotFake: ["Date", "nextTick", "setImmediate"] });
    try {
      const pending = renderPublicShell(request("/pricing"));
      // The wait starts when the read does; the shell first reads files.
      while (mockedGetSeedMembershipTiers.mock.calls.length === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      await jest.advanceTimersByTimeAsync(2_000);
      const { html, status } = await pending;

      expect(status).toBe(200);
      expect(html).toContain("appear on this page when it loads");
    } finally {
      jest.useRealTimers();
      finish([]);
    }
  });

  it.each([
    ["a custom-branded host", "launchpad", "university.example.edu"],
    ["a local host", "launchpad", "localhost:5000"],
    ["CoCalc Plus", "plus", "cocalc.ai"],
  ] as const)(
    "does not read or render tiers for %s",
    async (_label, product, host) => {
      mockedProduct.mockReturnValue(product);
      const { html, status } = await renderPublicShell(
        request("/pricing", {}, host),
      );

      expect(status).toBe(200);
      expect(mockedGetSeedMembershipTiers).not.toHaveBeenCalled();
      expect(html).not.toContain("<h3>Basic</h3>");
      expect(html).not.toMatch(/\$\s*\d/);
    },
  );
});

// The React footer (frontend/public/layout/shell.tsx) lists the same page
// links for the same sites; its tests use this matrix too.
describe("footer page links in the initial HTML", () => {
  const PLATFORM = [
    ["Features", "/features"],
    ["Products", "/products"],
    ["Pricing", "/pricing"],
  ];
  const RESOURCES = [
    ["Documentation", "/docs"],
    ["Guides", "/guides"],
    ["Support", "/support"],
  ];
  const COMPANY = [
    ["About", "/about"],
    ["News", "/news"],
  ];

  function footerOf(html: string): string | undefined {
    return html.match(
      /<footer data-cocalc-public-prerender="footer"[\s\S]*?<\/footer>/,
    )?.[0];
  }

  function navLinks(footer: string, name: string): string[][] {
    const nav = footer.match(
      new RegExp(`<nav aria-label="${name} footer links">[\\s\\S]*?</nav>`),
    )?.[0];
    return [...(nav ?? "").matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(
      ([, href, label]) => [label, href],
    );
  }

  // Where the <div> that opens at `start` closes, counting nested divs.
  function closeOfDiv(html: string, start: number): number {
    let depth = 0;
    for (const tag of html.slice(start).matchAll(/<div\b|<\/div>/g)) {
      depth += tag[0] === "</div>" ? -1 : 1;
      if (depth === 0) {
        return start + tag.index;
      }
    }
    return -1;
  }

  it.each([
    ["cocalc.ai", "launchpad", "cocalc.ai"],
    ["a self-hosted Launchpad", "launchpad", "launchpad.example.edu"],
    ["a customer-operated deployment", "rocket", "cocalc.example.com"],
    ["CoCalc Plus", "plus", "localhost:5000"],
  ] as const)(
    "links the footer's pages on %s",
    async (_site, product, host) => {
      mockedProduct.mockReturnValue(product);
      for (const path of ["/", "/about", "/docs", "/features"]) {
        const { html, status } = await renderPublicShell(
          request(path, {}, host),
        );
        const footer = footerOf(html);

        expect({ path, status }).toEqual({ path, status: 200 });
        expect(footer).toBeDefined();
        expect(
          [...footer!.matchAll(/<nav aria-label="([^"]*)">/g)].map(
            ([, name]) => name,
          ),
        ).toEqual([
          "Platform footer links",
          "Resources footer links",
          "Company footer links",
        ]);
        expect(
          [
            ...footer!.matchAll(
              /<nav [^>]*><p><strong>([^<]*)<\/strong><\/p><ul>/g,
            ),
          ].map(([, title]) => title),
        ).toEqual(["Platform", "Resources", "Company"]);
        expect(navLinks(footer!, "Platform")).toEqual(PLATFORM);
        expect(navLinks(footer!, "Resources")).toEqual(RESOURCES);
        expect(navLinks(footer!, "Company")).toEqual(COMPANY);
      }
    },
  );

  it("follows the page's crawler content inside the container the app replaces", async () => {
    const { html } = await renderPublicShell(request("/about"));
    const container = html.indexOf('<div id="cocalc-webapp-container">');
    const content = html.indexOf('<main data-cocalc-public-prerender="about"');
    const footer = html.indexOf(
      '<footer data-cocalc-public-prerender="footer"',
    );

    expect(container).toBeGreaterThanOrEqual(0);
    expect(content).toBeGreaterThan(container);
    expect(footer).toBeGreaterThan(html.indexOf("</main>", content));
    expect(html.indexOf("</footer>", footer)).toBeLessThan(
      closeOfDiv(html, container),
    );
    expect(html.match(/<footer/g)).toHaveLength(1);
  });

  it.each(["/news", "/auth/sign-in", "/features/no-such-page"])(
    "adds no footer where %s has no crawler content",
    async (path) => {
      const { html } = await renderPublicShell(request(path));

      expect(html).toContain('<div id="cocalc-webapp-container"></div>');
      expect(footerOf(html)).toBeUndefined();
    },
  );

  it("resolves the footer links under a base path", () => {
    const footer = renderPublicFooterPrerender("/prefix");

    expect(
      ["Platform", "Resources", "Company"].map((name) =>
        navLinks(footer, name).map(([, href]) => href),
      ),
    ).toEqual([
      ["/prefix/features", "/prefix/products", "/prefix/pricing"],
      ["/prefix/docs", "/prefix/guides", "/prefix/support"],
      ["/prefix/about", "/prefix/news"],
    ]);
  });
});

describe("public shell framing headers", () => {
  function serve(target: string): Promise<Record<string, string>> {
    return new Promise((resolve) => {
      const headers: Record<string, string> = {};
      const res: any = {
        setHeader: (name: string, value: string) => {
          headers[name.toLowerCase()] = value;
        },
        vary: () => {},
        redirect: () => resolve(headers),
        status: () => res,
        type: () => res,
        send: () => resolve(headers),
      };
      servePublicShell(request("/static/public.html", { target }), res);
    });
  }

  it.each([
    "/auth/oauth/authorize?response_type=code&client_id=sagebrush",
    "/auth/x/../oauth/authorize?response_type=code&client_id=sagebrush",
    "/auth/sign-in",
    "/invites/abc123",
    "/sso/google",
  ])("denies framing for %s", async (target) => {
    const headers = await serve(target);
    expect(headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(headers["x-frame-options"]).toBe("DENY");
  });

  it("denies framing for an auth page served at its own path", async () => {
    const headers = await new Promise<Record<string, string>>((resolve) => {
      const headers: Record<string, string> = {};
      const res: any = {
        setHeader: (name: string, value: string) => {
          headers[name.toLowerCase()] = value;
        },
        vary: () => {},
        redirect: () => resolve(headers),
        status: () => res,
        type: () => res,
        send: () => resolve(headers),
      };
      servePublicShell(request("/auth/sign-in"), res);
    });
    expect(headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(headers["x-frame-options"]).toBe("DENY");
  });

  it.each(["/sso/google", "/invites/abc123", "/redeem/xyz"])(
    "denies framing for %s served at its own path",
    async (path) => {
      const headers = await new Promise<Record<string, string>>((resolve) => {
        const headers: Record<string, string> = {};
        const res: any = {
          setHeader: (name: string, value: string) => {
            headers[name.toLowerCase()] = value;
          },
          vary: () => {},
          redirect: () => resolve(headers),
          status: () => res,
          type: () => res,
          send: () => resolve(headers),
        };
        servePublicShell(request(path), res);
      });
      expect(headers["x-frame-options"]).toBe("DENY");
    },
  );

  it("leaves other public pages as they were", async () => {
    const headers = await serve("/features/jupyter-notebook");
    expect(headers["content-security-policy"]).toBeUndefined();
    expect(headers["x-frame-options"]).toBeUndefined();
  });
});
