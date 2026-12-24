// Price sync for /macbook. Runs as a Railway Function (Bun) with a volume.
// Needs SYNC_CODE and ALLOWED_ORIGIN variables. The code is never stored in this repo.
import { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";

const dir = Bun.env.RAILWAY_VOLUME_MOUNT_PATH || Bun.env.DATA_DIR;
const code = Bun.env.SYNC_CODE || "";
const origin = Bun.env.ALLOWED_ORIGIN || "";
const ready = Boolean(dir && code && origin);
const db = ready ? new Database(`${dir}/prices.sqlite`, { create: true }) : null;
let boots = 0;
if (db) {
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE IF NOT EXISTS stores(id TEXT PRIMARY KEY, t INTEGER NOT NULL, doc TEXT NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v INTEGER NOT NULL)");
  db.exec("INSERT INTO meta VALUES('boots',1) ON CONFLICT(k) DO UPDATE SET v=v+1");
  boots = (db.query("SELECT v FROM meta WHERE k='boots'").get() as { v: number }).v;
}
const hash = (s: string) => createHash("sha256").update(s).digest();
const want = hash(`Bearer ${code}`);
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization,content-type",
  "Access-Control-Allow-Methods": "GET,PUT",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
  Vary: "Origin",
};
const send = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });

Bun.serve({
  port: Number(Bun.env.PORT || 3000),
  maxRequestBodySize: 64 * 1024,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    // boots goes up on each restart, which shows the volume is keeping data
    if (path === "/") return send({ ok: ready, boots }, ready ? 200 : 503);
    if (!db) return send({ error: "not set up" }, 503);
    if (!timingSafeEqual(hash(req.headers.get("authorization") || ""), want)) return send({ error: "wrong code" }, 401);

    if (path === "/stores" && req.method === "GET") {
      const rows = db.query("SELECT id,doc FROM stores").all() as { id: string; doc: string }[];
      return send(Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.doc)])));
    }
    const m = path.match(/^\/stores\/([a-z0-9-]{1,60})$/);
    if (m && req.method === "PUT") {
      const doc = await req.json().catch(() => null);
      if (!doc || typeof doc !== "object" || Array.isArray(doc) || !Number.isSafeInteger(doc.t)) return send({ error: "bad data" }, 400);
      const { n } = db.query("SELECT count(*) n FROM stores").get() as { n: number };
      if (n >= 500 && !db.query("SELECT 1 FROM stores WHERE id=?").get(m[1])) return send({ error: "full" }, 409);
      // the newest edit of a store wins, whichever device it reaches us from
      db.query("INSERT INTO stores VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET t=excluded.t,doc=excluded.doc WHERE excluded.t>stores.t").run(m[1], doc.t, JSON.stringify(doc));
      return send({ ok: true });
    }
    return send({ error: "not found" }, 404);
  },
});
