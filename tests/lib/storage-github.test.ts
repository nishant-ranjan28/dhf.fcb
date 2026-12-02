import { afterEach, describe, it, expect, vi } from "vitest";
import {
  docPath,
  flushGithubBatch,
  githubDocStore,
  withGithubBatch,
} from "@/lib/storage/github";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHub document store", () => {
  it("creates collision-free paths", () => {
    expect(docPath("blog:post:my-story")).toMatch(
      /^data\/store\/blog_post_my-story-[0-9a-f]{10}\.json$/,
    );
    expect(docPath("blog:post:my-story")).toBe(docPath("blog:post:my-story"));
    expect(docPath("blog:post:other")).not.toBe(docPath("blog:post:my-story"));
  });

  it("reads, writes and deletes JSON documents through the Contents API", async () => {
    vi.stubEnv("GITHUB_BLOG_TOKEN", "test-token");
    vi.stubEnv("GITHUB_BLOG_REPO", "owner/repo");
    let stored = "";
    const requests: { url: string; method: string }[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      requests.push({ url, method });
      if (method === "GET" && url.includes("?ref=")) {
        return stored
          ? json({ sha: "sha1", content: stored })
          : json({}, 404);
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { content: string };
        stored = body.content;
        return json({ content: {} }, 201);
      }
      if (method === "DELETE") return json({ content: {} }, 200);
      return json({}, 404);
    });

    const store = githubDocStore();
    expect(await store.get("blog:post:x")).toBeNull();

    await store.set("blog:post:x", { value: { slug: "x" } });
    const put = requests.find((r) => r.method === "PUT");
    expect(put?.url).toContain(docPath("blog:post:x"));
    expect(put?.url).not.toContain("?");

    // Fresh instance avoids the 10-second read cache.
    expect((await githubDocStore().get("blog:post:x"))?.value).toEqual({ slug: "x" });

    await store.del("blog:post:x");
    expect(requests.some((r) => r.method === "DELETE")).toBe(true);
  });

  it("caches a failing key briefly instead of calling GitHub on every read", async () => {
    vi.stubEnv("GITHUB_BLOG_TOKEN", "test-token");
    vi.stubEnv("GITHUB_BLOG_REPO", "owner/repo");
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(json({}, 403));

    const key = "blog:post:outage-403";
    await expect(githubDocStore().get(key)).rejects.toThrow(/HTTP 403/);
    await expect(githubDocStore().get(key)).rejects.toThrow(/HTTP 403/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

/** Stub the Git Data API so a batch becomes one commit. */
function mockGitData() {
  const calls: { url: string; method: string; body: unknown }[] = [];
  let blob = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith("/git/ref/heads/main")) {
      return json({ object: { sha: "head1" } });
    }
    if (url.includes("/git/commits/head1")) {
      return json({ tree: { sha: "tree1" } });
    }
    if (url.endsWith("/git/blobs")) {
      blob += 1;
      return json({ sha: `blob${blob}` }, 201);
    }
    if (url.endsWith("/git/trees")) return json({ sha: "tree2" }, 201);
    if (url.endsWith("/git/commits")) return json({ sha: "commit2" }, 201);
    if (url.includes("/git/refs/heads/main")) return json({ }, 200);
    return json({}, 404);
  });
  return calls;
}

function commitCalls(calls: { url: string; method: string }[]) {
  return calls.filter((c) => c.method === "POST" && c.url.endsWith("/git/commits"));
}

describe("GitHub document store batching", () => {
  it("commits every queued write in one commit", async () => {
    vi.stubEnv("GITHUB_BLOG_TOKEN", "test-token");
    vi.stubEnv("GITHUB_BLOG_REPO", "owner/repo");
    const calls = mockGitData();
    const store = githubDocStore();

    await withGithubBatch(async () => {
      await store.set("batch:a", { value: { n: 1 } });
      await store.set("batch:b", { value: { n: 2 } });
      // Reads inside the batch see the queued value without touching the API.
      expect((await store.get<{ n: number }>("batch:a"))?.value).toEqual({ n: 1 });
      await store.del("batch:c");
    });

    expect(commitCalls(calls)).toHaveLength(1);
    expect(calls.some((c) => c.method === "PUT")).toBe(false);
    const tree = calls.find((c) => c.method === "POST" && c.url.endsWith("/git/trees"));
    const entries = (tree?.body as { tree: { path: string; sha: string | null }[] }).tree;
    expect(entries).toHaveLength(3);
    expect(entries.find((e) => e.path === docPath("batch:c"))?.sha).toBeNull();
    expect(entries.find((e) => e.path === docPath("batch:a"))?.sha).toBe("blob1");
  });

  it("flushes at an explicit checkpoint, then starts a new commit", async () => {
    vi.stubEnv("GITHUB_BLOG_TOKEN", "test-token");
    vi.stubEnv("GITHUB_BLOG_REPO", "owner/repo");
    const calls = mockGitData();
    const store = githubDocStore();

    await withGithubBatch(async () => {
      await store.set("batch:early-1", { value: 1 });
      await store.set("batch:early-2", { value: 2 });
      await flushGithubBatch();
      expect(commitCalls(calls)).toHaveLength(1);

      await store.set("batch:late-1", { value: 3 });
      await store.set("batch:late-2", { value: 4 });
    });

    expect(commitCalls(calls)).toHaveLength(2);
  });

  it("falls back to per-key writes when the batch commit fails", async () => {
    vi.stubEnv("GITHUB_BLOG_TOKEN", "test-token");
    vi.stubEnv("GITHUB_BLOG_REPO", "owner/repo");
    const puts: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/git/ref/heads/main")) return json({ message: "boom" }, 500);
      if (method === "GET" && url.includes("?ref=")) return json({}, 404);
      if (method === "PUT") {
        puts.push(url);
        return json({}, 201);
      }
      return json({}, 404);
    });

    await withGithubBatch(async () => {
      const store = githubDocStore();
      await store.set("batch:fallback-1", { value: 1 });
      await store.set("batch:fallback-2", { value: 2 });
    });

    expect(puts).toHaveLength(2);
  });

  it("keeps writing one document at a time outside a batch", async () => {
    vi.stubEnv("GITHUB_BLOG_TOKEN", "test-token");
    vi.stubEnv("GITHUB_BLOG_REPO", "owner/repo");
    const methods: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      if (method === "GET") return json({}, 404);
      return json({}, 201);
    });

    await githubDocStore().set("batch:single", { value: 1 });
    expect(methods).toEqual(["GET", "PUT"]);
  });
});
