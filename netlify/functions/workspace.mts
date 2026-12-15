import type { Config } from "@netlify/functions";
import { purgeCache } from "@netlify/functions";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { workspaces } from "../../db/schema.js";

// Everyone on the team shares this single workspace row.
const WORKSPACE_ID = "shared";
const CACHE_TAG = "team-workspace";
const MAX_STATE_BYTES = 4 * 1024 * 1024;

// Reads are cached briefly on Netlify's CDN so frequent polling by open tabs
// doesn't run this function each time. Every save purges the cache, so
// teammates normally see new changes within a few seconds.
const cachedHeaders = {
  "Cache-Control": "public, max-age=0, must-revalidate",
  "Netlify-CDN-Cache-Control": "public, durable, s-maxage=10",
  "Netlify-Cache-Tag": CACHE_TAG,
};

const noStore = { "Cache-Control": "no-store" };

async function readWorkspace() {
  const [row] = await db
    .select({ state: workspaces.state, version: workspaces.version, updatedAt: workspaces.updatedAt })
    .from(workspaces)
    .where(eq(workspaces.id, WORKSPACE_ID));
  return row ?? null;
}

export default async (req: Request) => {
  const url = new URL(req.url);
  const versionOnly = url.pathname.endsWith("/version");

  try {
    if (req.method === "GET") {
      if (versionOnly) {
        const [row] = await db
          .select({ version: workspaces.version })
          .from(workspaces)
          .where(eq(workspaces.id, WORKSPACE_ID));
        return Response.json({ version: row?.version ?? 0 }, { headers: cachedHeaders });
      }
      const row = await readWorkspace();
      return Response.json(
        { version: row?.version ?? 0, state: row?.state ?? null, updatedAt: row?.updatedAt ?? null },
        { headers: cachedHeaders },
      );
    }

    if (req.method === "PUT" && !versionOnly) {
      const raw = await req.text();
      if (raw.length > MAX_STATE_BYTES) {
        return Response.json({ error: "Workspace is too large to save" }, { status: 413, headers: noStore });
      }

      let body: { state?: unknown; baseVersion?: unknown };
      try {
        body = JSON.parse(raw);
      } catch {
        return Response.json({ error: "Invalid JSON" }, { status: 400, headers: noStore });
      }

      const state = body.state;
      const baseVersion = Number(body.baseVersion);
      if (!state || typeof state !== "object" || Array.isArray(state) || !Number.isInteger(baseVersion) || baseVersion < 0) {
        return Response.json({ error: "Expected { state: object, baseVersion: integer }" }, { status: 400, headers: noStore });
      }

      let saved: { version: number }[] = [];
      if (baseVersion === 0) {
        // First save ever: create the row unless a teammate beat us to it.
        saved = await db
          .insert(workspaces)
          .values({ id: WORKSPACE_ID, state, version: 1 })
          .onConflictDoNothing()
          .returning({ version: workspaces.version });
      } else {
        // Only save if nobody else saved since this client last synced.
        saved = await db
          .update(workspaces)
          .set({ state, version: sql`${workspaces.version} + 1`, updatedAt: new Date() })
          .where(and(eq(workspaces.id, WORKSPACE_ID), eq(workspaces.version, baseVersion)))
          .returning({ version: workspaces.version });
      }

      if (saved.length === 0) {
        // Someone else saved first: send back the latest copy so the client can merge and retry.
        const current = await readWorkspace();
        return Response.json(
          { error: "conflict", version: current?.version ?? 0, state: current?.state ?? null },
          { status: 409, headers: noStore },
        );
      }

      try {
        await purgeCache({ tags: [CACHE_TAG] });
      } catch (err) {
        // Not fatal: cached reads expire on their own within seconds.
        console.warn("Cache purge failed:", err);
      }

      return Response.json({ version: saved[0].version }, { headers: noStore });
    }

    return new Response("Method not allowed", { status: 405, headers: { ...noStore, Allow: "GET, PUT" } });
  } catch (err) {
    console.error("Workspace API error:", err);
    return Response.json({ error: "Server error" }, { status: 500, headers: noStore });
  }
};

export const config: Config = {
  path: ["/api/workspace", "/api/workspace/version"],
};
