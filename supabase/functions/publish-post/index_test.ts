// deno test --no-lock --deny-net supabase/functions/publish-post/index_test.ts
import { strict as assert } from "node:assert";

const config: Record<string, string> = {
  ADMIN_USER_ID: "admin",
  SUPABASE_URL: "https://supabase.invalid",
  SUPABASE_ANON_KEY: "test-key",
  GITHUB_TOKEN: "test-token",
  GITHUB_REPO: "test/blog",
  GITHUB_BRANCH: "writing/test",
};

type Handler = (request: Request) => Promise<Response>;
let handler: Handler;

// Load the real function and SDK without starting a listener.
const serve = Deno.serve;
try {
  Object.defineProperty(Deno, "serve", {
    value: (callback: Handler) => {
      handler = callback;
    },
  });
  await import("./index.ts");
} finally {
  Object.defineProperty(Deno, "serve", { value: serve });
}

type MockResponse = Response | (() => never);

interface Scenario {
  slug?: string;
  method?: string;
  token?: string;
  identity?: string;
  expected: number;
  listing?: MockResponse;
  put?: MockResponse;
  githubRequests?: number;
}

function tree(...paths: string[]) {
  return Response.json({
    truncated: false,
    tree: paths.map((path) => ({ path })),
  });
}

function networkFailure(): never {
  throw new TypeError("network unavailable");
}

function responseFor(mock: MockResponse | undefined, fallback: () => Response) {
  return typeof mock === "function" ? mock() : mock ?? fallback();
}

const origin = "https://enitsed.github.io";
const commitUrl = "https://github.com/test/blog/commit/example";
const publishedPath = /^_posts\/\d{4}-\d{2}-\d{2}-welcome\.md$/;

async function run(scenario: Scenario) {
  const authRequests: string[] = [];
  const githubRequests: { url: URL; init: RequestInit | undefined }[] = [];
  const unexpectedRequests: string[] = [];
  const originalFetch = globalThis.fetch;
  const getEnv = Deno.env.get;

  try {
    Deno.env.get = (key) => config[key];
    globalThis.fetch = (input, init) =>
      Promise.resolve().then(() => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin === config.SUPABASE_URL) {
          authRequests.push(url.pathname);
          return Response.json({
            id: scenario.identity ?? "admin",
            aud: "authenticated",
          });
        }
        if (url.origin !== "https://api.github.com") {
          unexpectedRequests.push(url.origin);
          return networkFailure();
        }

        githubRequests.push({ url, init });
        if (init?.method === "PUT") {
          return responseFor(scenario.put, () =>
            Response.json({
              commit: { html_url: commitUrl },
            }, { status: 201 }));
        }
        return responseFor(
          scenario.listing,
          () => tree("_posts/2026-07-20-welcome-old.md"),
        );
      });

    const method = scenario.method ?? "POST";
    const authorization = scenario.token ?? "Bearer test-session";
    const response = await handler(
      new Request("https://supabase.invalid/functions/v1/publish-post", {
        method,
        headers: { Authorization: authorization, Origin: origin },
        body: method === "POST"
          ? JSON.stringify({
            title: "새 글",
            slug: scenario.slug ?? "welcome",
            body: "본문",
          })
          : undefined,
      }),
    );

    assert.deepEqual(unexpectedRequests, []);
    assert.deepEqual(
      authRequests,
      method === "POST" && authorization ? ["/auth/v1/user"] : [],
    );
    assert.equal(githubRequests.length, scenario.githubRequests ?? 0);
    assert.equal(response.status, scenario.expected);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);

    const [listing, commit] = githubRequests;
    if (listing) {
      assert.equal(listing.init?.method ?? "GET", "GET");
      assert.ok(listing.init?.signal instanceof AbortSignal);
      assert.equal(
        listing.url.pathname,
        "/repos/test/blog/git/trees/refs%2Fheads%2Fwriting%2Ftest",
      );
      assert.equal(listing.url.searchParams.get("recursive"), "1");
    }
    if (commit) {
      assert.equal(commit.init?.method, "PUT");
      assert.ok(commit.init?.signal instanceof AbortSignal);
      assert.match(
        commit.url.pathname.replace("/repos/test/blog/contents/", ""),
        publishedPath,
      );
      const request = JSON.parse(String(commit.init?.body));
      assert.equal(request.branch, "writing/test");
      assert.equal("sha" in request, false);
      const bytes = Uint8Array.from(
        atob(request.content),
        (char) => char.charCodeAt(0),
      );
      assert.match(new TextDecoder().decode(bytes), /\n---\n본문\n$/);
    }

    const body = await response.json();
    if (scenario.expected === 201) {
      assert.match(body.path, publishedPath);
      assert.equal(body.commit_url, commitUrl);
    } else {
      assert.equal(typeof body.message, "string");
    }
  } finally {
    Deno.env.get = getEnv;
    globalThis.fetch = originalFetch;
  }
}

Deno.test("creates a canonical post with the existing response and no overwrite SHA", () =>
  run({ expected: 201, githubRequests: 2 }));

Deno.test("keeps authentication and authorization ahead of GitHub", async () => {
  await run({ token: "", expected: 401 });
  await run({ identity: "viewer", expected: 403 });
  await run({ method: "GET", expected: 405 });
});

Deno.test("blocks a slug from a different date or Jekyll-normalized historical path", async () => {
  await run({
    listing: tree("_posts/2026-07-20-welcome.markdown"),
    expected: 409,
    githubRequests: 1,
  });
  await run({
    listing: tree("sub/_posts/2026-7-20--welcome-.md"),
    expected: 409,
    githubRequests: 1,
  });
  await run({
    listing: tree("_posts/welcome.md"),
    expected: 201,
    githubRequests: 2,
  });
});

Deno.test("rejects reserved routes and noncanonical spellings before contacting GitHub", async () => {
  for (const slug of ["tags", "page0", "page00002", "page999"]) {
    await run({ slug, expected: 409 });
  }
  for (const slug of ["tags-", "-page2", "a--b", "ABC", "-", "a".repeat(121)]) {
    await run({ slug, expected: 422 });
  }
});

Deno.test("fails closed on incomplete or unavailable GitHub trees", async () => {
  const failures = [
    Response.json({ truncated: true, tree: [] }),
    Response.json({ tree: [] }),
    Response.json({ truncated: false, tree: [{}] }),
    Response.json(null),
    new Response("malformed"),
    new Response(null, { status: 404 }),
    new Response(null, { status: 429 }),
    networkFailure,
  ];
  for (const listing of failures) {
    await run({ listing, expected: 502, githubRequests: 1 });
  }
});

Deno.test("does not retry a failed write or attempt an overwrite after a concurrent create", async () => {
  for (
    const put of [
      new Response(null, { status: 409 }),
      new Response(null, { status: 422 }),
      networkFailure,
    ]
  ) {
    await run({ put, expected: 502, githubRequests: 2 });
  }
});
