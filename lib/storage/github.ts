// GitHub Contents API as a tiny durable JSON document store.
//
// This exists so BarcaPulse can keep publishing when Upstash is throttled.
// It is deliberately boring: one JSON document per key, committed to this
// repo on every write. A free GitHub repo has no monthly bandwidth wall, and
// the site already has a token for the Reels workflows.
//
// Cost note: every write becomes a commit on `main`, and every commit on the
// production branch is a *created deployment*. Hobby allows 100 deployments
// per day, so a pipeline that writes ~10 keys per hourly run (~240/day) will
// exhaust the quota and block real deploys. Keep multi-key flows batched into
// one commit rather than one per key.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

const API_ROOT = "https://api.github.com";
const STORE_DIR = "data/store";
const CACHE_TTL_MS = 10_000;
/**
 * A failing key must not fire a fresh Contents API request (with its 15s
 * timeout) on every page view during an outage — that was a measurable
 * source of error-driven CPU. Cache the failure message briefly and rethrow
 * it locally until the window expires. Successful writes clear it early.
 */
const FAILURE_CACHE_TTL_MS = 30_000;
const failureCache = new Map<string, { message: string; at: number }>();

export interface StoredDoc<T = unknown> {
  value: T;
  /** Unix ms. Redis-style TTLs are stored alongside the value. */
  expiresAt?: number;
}

interface ContentResponse {
  sha?: string;
  content?: string;
}

export interface GithubDocStore {
  get<T>(key: string): Promise<StoredDoc<T> | null>;
  set<T>(key: string, doc: StoredDoc<T>): Promise<void>;
  del(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

function credentials() {
  const token =
    process.env.GITHUB_BLOG_TOKEN?.trim() ||
    process.env.GITHUB_DISPATCH_TOKEN?.trim();
  const repo =
    process.env.GITHUB_BLOG_REPO?.trim() ||
    process.env.REELS_GITHUB_REPO?.trim() ||
    "nishant-ranjan28/dhf.fcb";
  if (!token) {
    throw new Error(
      "GitHub storage token missing: set GITHUB_BLOG_TOKEN (or GITHUB_DISPATCH_TOKEN) in Vercel",
    );
  }
  return { token, repo };
}

/** Safe, collision-free filename that is still readable in the repo. */
export function docPath(key: string): string {
  const readable = key.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "key";
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `${STORE_DIR}/${readable}-${hash}.json`;
}

function pathFromDocPath(docPathValue: string): string {
  const name = docPathValue.slice(docPathValue.lastIndexOf("/") + 1);
  // filename is <readable>-<10 hex chars>.json
  const match = name.match(/-([0-9a-f]{10})\.json$/);
  return match ? match[1] : "";
}

const cache = new Map<string, { doc: StoredDoc; at: number }>();

function cacheKey(key: string): string {
  return key;
}

async function ghApi<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const { token, repo } = credentials();
  const url = `${API_ROOT}/repos/${repo}/${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : null) as T,
  };
}

async function api<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  return ghApi<T>(`contents/${path}`, init);
}

/** One queued document write inside a batch. */
type BatchEntry =
  | { kind: "set"; key: string; path: string; content: string; doc: StoredDoc }
  | { kind: "delete"; key: string; path: string };

const batchScope = new AsyncLocalStorage<Map<string, BatchEntry>>();

/**
 * Coalesce every store write made inside `fn` into one commit.
 *
 * Each commit on the production branch is a created deployment, and Hobby
 * allows 100 of those per day. A single publish writes ~10 keys, so committing
 * per key burns the deploy quota fast enough to block real releases.
 */
export function withGithubBatch<T>(fn: () => Promise<T>): Promise<T> {
  const entries = new Map<string, BatchEntry>();
  return batchScope.run(entries, async () => {
    try {
      return await fn();
    } finally {
      try {
        await commitBatch(entries);
      } catch (error) {
        // A failed final flush must not mask the caller's real error.
        console.error(
          JSON.stringify({
            kind: "github-store-batch",
            flush: "failed",
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
  });
}

/**
 * Commit whatever is queued so far without leaving the batch. Use before slow,
 * best-effort work (social announce) so an early return cannot drop the docs
 * that were already written.
 */
export async function flushGithubBatch(): Promise<void> {
  const entries = batchScope.getStore();
  if (entries) await commitBatch(entries);
}

const MAX_BATCH_ATTEMPTS = 3;

async function commitBatch(entries: Map<string, BatchEntry>): Promise<void> {
  if (entries.size === 0) return;
  const queued = [...entries.values()];
  entries.clear();
  if (queued.length === 1) {
    const [only] = queued;
    if (only.kind === "set") {
      await directSet(only.key, only.doc);
    } else {
      await directDel(only.key);
    }
    return;
  }

  try {
    await commitViaGitData(queued);
  } catch (error) {
    console.warn(
      JSON.stringify({
        kind: "github-store-batch",
        fallback: "per-key",
        keys: queued.length,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    for (const entry of queued) {
      if (entry.kind === "set") await directSet(entry.key, entry.doc);
      else await directDel(entry.key);
    }
  }
}

async function commitViaGitData(queued: BatchEntry[]): Promise<void> {
  const branch = "main";
  const message = `store: update ${queued
    .slice(0, 3)
    .map((entry) => entry.key)
    .join(", ")}${queued.length > 3 ? ` +${queued.length - 3} more` : ""}`;

  for (let attempt = 0; attempt < MAX_BATCH_ATTEMPTS; attempt++) {
    const ref = await ghApi<{ object?: { sha?: string } }>(`git/ref/heads/${branch}`);
    const headSha = ref.body?.object?.sha;
    if (ref.status !== 200 || !headSha) {
      throw new Error(`GitHub batch read failed: HTTP ${ref.status}`);
    }
    const head = await ghApi<{ tree?: { sha?: string } }>(`git/commits/${headSha}`);
    const baseTree = head.body?.tree?.sha;
    if (head.status !== 200 || !baseTree) {
      throw new Error(`GitHub batch commit read failed: HTTP ${head.status}`);
    }

    const tree: {
      path: string;
      mode: "100644";
      type: "blob";
      sha: string | null;
    }[] = [];
    for (const entry of queued) {
      if (entry.kind === "delete") {
        tree.push({ path: entry.path, mode: "100644", type: "blob", sha: null });
        continue;
      }
      const blob = await ghApi<{ sha?: string }>("git/blobs", {
        method: "POST",
        body: JSON.stringify({ content: entry.content, encoding: "base64" }),
      });
      if (blob.status !== 201 || !blob.body?.sha) {
        throw new Error(`GitHub batch blob failed: HTTP ${blob.status}`);
      }
      tree.push({ path: entry.path, mode: "100644", type: "blob", sha: blob.body.sha });
    }

    const newTree = await ghApi<{ sha?: string }>("git/trees", {
      method: "POST",
      body: JSON.stringify({ base_tree: baseTree, tree }),
    });
    if (newTree.status !== 201 || !newTree.body?.sha) {
      throw new Error(`GitHub batch tree failed: HTTP ${newTree.status}`);
    }

    const commit = await ghApi<{ sha?: string }>("git/commits", {
      method: "POST",
      body: JSON.stringify({
        message,
        tree: newTree.body.sha,
        parents: [headSha],
      }),
    });
    if (commit.status !== 201 || !commit.body?.sha) {
      throw new Error(`GitHub batch commit failed: HTTP ${commit.status}`);
    }

    const update = await ghApi(`git/refs/heads/${branch}`, {
      method: "PATCH",
      body: JSON.stringify({ sha: commit.body.sha }),
    });
    if (update.status === 200) {
      for (const entry of queued) {
        if (entry.kind === "set") {
          cache.set(cacheKey(entry.key), { doc: entry.doc, at: Date.now() });
        } else {
          cache.delete(cacheKey(entry.key));
        }
        failureCache.delete(cacheKey(entry.key));
      }
      return;
    }
    if (update.status !== 409 && update.status !== 422) {
      throw new Error(`GitHub batch ref update failed: HTTP ${update.status}`);
    }
    // Another commit landed between our read and write: rebuild on the new head.
  }
  throw new Error("GitHub batch ref update conflicted");
}

/** Single-document write, bypassing any active batch. */
async function directSet<T>(key: string, doc: StoredDoc<T>): Promise<void> {
  const path = docPath(key);
  const encoded = Buffer.from(JSON.stringify(doc), "utf8").toString("base64");
  const branch = "main";
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await api<ContentResponse>(`${path}?ref=${branch}`);
    const sha = current.status === 200 ? current.body?.sha : undefined;
    const res = await api<ContentResponse>(path, {
      method: "PUT",
      body: JSON.stringify({
        message: `store: update ${key}`,
        content: encoded,
        branch,
        ...(sha ? { sha } : {}),
      }),
    });
    if (res.status === 200 || res.status === 201) {
      cache.set(cacheKey(key), { doc: doc as StoredDoc, at: Date.now() });
      failureCache.delete(cacheKey(key));
      return;
    }
    if (res.status !== 409 && res.status !== 422) {
      throw new Error(`GitHub store write failed for ${key}: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 200)}`);
    }
  }
  throw new Error(`GitHub store write conflict for ${key}`);
}

/** Single-document delete, bypassing any active batch. */
async function directDel(key: string): Promise<void> {
  const path = docPath(key);
  const current = await api<ContentResponse>(`${path}?ref=main`);
  cache.delete(cacheKey(key));
  if (current.status === 404) return;
  if (current.status !== 200 || !current.body?.sha) {
    throw new Error(`GitHub store delete failed for ${key}: HTTP ${current.status}`);
  }
  const res = await api<ContentResponse>(path, {
    method: "DELETE",
    body: JSON.stringify({
      message: `store: delete ${key}`,
      sha: current.body.sha,
      branch: "main",
    }),
  });
  if (res.status !== 200) {
    throw new Error(`GitHub store delete failed for ${key}: HTTP ${res.status}`);
  }
}

/** Make a GitHub Contents store scoped to this app's repo and token. */
export function githubDocStore(): GithubDocStore {
  return {
    async get<T>(key: string): Promise<StoredDoc<T> | null> {
      const pending = batchScope.getStore()?.get(docPath(key));
      if (pending) {
        if (pending.kind === "delete") return null;
        const doc = pending.doc as StoredDoc<T>;
        return doc.expiresAt && doc.expiresAt <= Date.now() ? null : doc;
      }
      const ck = cacheKey(key);
      const failure = failureCache.get(ck);
      if (failure && Date.now() - failure.at < FAILURE_CACHE_TTL_MS) {
        throw new Error(failure.message);
      }
      const hit = cache.get(ck);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
        return hit.doc.expiresAt && hit.doc.expiresAt <= Date.now()
          ? null
          : (hit.doc as StoredDoc<T>);
      }
      const path = docPath(key);
      const { status, body } = await api<ContentResponse>(
        `${path}?ref=main`,
      );
      if (status === 404) {
        cache.delete(ck);
        failureCache.delete(ck);
        return null;
      }
      if (status !== 200 || !body?.content) {
        const message = `GitHub store read failed for ${key}: HTTP ${status}`;
        failureCache.set(ck, { message, at: Date.now() });
        throw new Error(message);
      }
      const doc = JSON.parse(
        Buffer.from(body.content.replace(/\s/g, ""), "base64").toString("utf8"),
      ) as StoredDoc<T>;
      if (doc.expiresAt && doc.expiresAt <= Date.now()) return null;
      cache.set(ck, { doc: doc as StoredDoc, at: Date.now() });
      failureCache.delete(ck);
      return doc;
    },

    async set<T>(key: string, doc: StoredDoc<T>): Promise<void> {
      const entries = batchScope.getStore();
      if (entries) {
        const path = docPath(key);
        entries.set(path, {
          kind: "set",
          key,
          path,
          content: Buffer.from(JSON.stringify(doc), "utf8").toString("base64"),
          doc: doc as StoredDoc,
        });
        cache.set(cacheKey(key), { doc: doc as StoredDoc, at: Date.now() });
        failureCache.delete(cacheKey(key));
        return;
      }
      await directSet(key, doc);
    },

    async del(key: string): Promise<void> {
      const entries = batchScope.getStore();
      if (entries) {
        const path = docPath(key);
        entries.set(path, { kind: "delete", key, path });
        cache.delete(cacheKey(key));
        return;
      }
      await directDel(key);
    },

    async keys(): Promise<string[]> {
      const { status, body } = await api<{ name: string }[]>(STORE_DIR);
      if (status === 404) return [];
      if (status !== 200 || !Array.isArray(body)) {
        throw new Error(`GitHub store list failed: HTTP ${status}`);
      }
      // Only used by diagnostics; key hashes are not reversible.
      return body.map((f) => pathFromDocPath(f.name)).filter(Boolean);
    },
  };
}
