// Price sync for /macbook. Runs as a Railway Function (Bun) with a volume.
// Open on purpose: anyone with the page can read and edit. So it only accepts
// well-formed price entries, limits writes, and keeps replaced versions in `history`.
import { Database } from "bun:sqlite";

const dir = Bun.env.RAILWAY_VOLUME_MOUNT_PATH || Bun.env.DATA_DIR;
const origin = Bun.env.ALLOWED_ORIGIN || "";
const db = dir && origin ? new Database(`${dir}/prices.sqlite`, { create: true }) : null;
db?.exec("PRAGMA journal_mode=WAL");
db?.exec("CREATE TABLE IF NOT EXISTS stores(id TEXT PRIMARY KEY, t INTEGER NOT NULL, doc TEXT NOT NULL)");
db?.exec("CREATE TABLE IF NOT EXISTS history(n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, t INTEGER NOT NULL, doc TEXT NOT NULL)");

const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization,content-type",
  "Access-Control-Allow-Methods": "GET,PUT",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
  Vary: "Origin",
};
const send = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (o: Obj, keys: Record<string, number>) =>
  Object.fromEntries(Object.entries(keys).filter(([k]) => typeof o[k] === "string").map(([k, max]) => [k, (o[k] as string).slice(0, max)]));
const pick = (v: unknown, from: string[]) => (Array.isArray(v) ? from.filter((x) => v.includes(x)) : []);
const COLS = ["sky", "silver", "starlight", "midnight"];
const VARS = ["16GB / 512GB", "16GB / 1TB", "24GB / 512GB", "24GB / 1TB"];
const time = (v: unknown) => (Number.isSafeInteger(v) && (v as number) > 0 && (v as number) < Date.now() + 864e5 ? (v as number) : 0);

// rebuilds the entry from known fields only, so nothing else can be stored
function clean(d: unknown) {
  if (!isObj(d) || !time(d.t)) return null;
  const out: Obj = { t: d.t };
  if (d.custom === true) out.custom = true;
  if (d.gone === true) out.gone = true;
  if (isObj(d.info)) out.info = text(d.info, { n: 100, a: 100, p: 30, m: 500 });
  const q = isObj(d.M5) ? d.M5 : isObj(d.M6) ? d.M6 : null;
  if (q) {
    const s = text(q, { price: 20, off: 20, bank: 100, note: 2000, stat: 10, cc: 5 });
    if (!["", "ok", "na", "back", "out"].includes(s.stat ?? "")) delete s.stat;
    if (!["", "yes", "no"].includes(s.cc ?? "")) delete s.cc;
    out.M5 = { ...s, at: time(q.at) || d.t, cols: pick(q.cols, COLS), vars: pick(q.vars, VARS) };
  }
  return out;
}

let minute = 0;
const hits = new Map<string, number>();
function tooMany(req: Request) {
  const now = Math.floor(Date.now() / 6e4);
  if (now !== minute) { minute = now; hits.clear(); }
  const ip = req.headers.get("x-real-ip") || "?";
  hits.set(ip, (hits.get(ip) || 0) + 1);
  return hits.get(ip)! > 240;
}

Bun.serve({
  port: Number(Bun.env.PORT || 3000),
  maxRequestBodySize: 16 * 1024,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (!db) return send({ ok: false }, 503);
    if (path === "/") return send({ ok: true, open: true });
    if (path === "/stores" && req.method === "GET") {
      const rows = db.query("SELECT id,doc FROM stores").all() as { id: string; doc: string }[];
      return send(Object.fromEntries(rows.map((r) => [r.id, JSON.parse(r.doc)])));
    }
    const id = path.match(/^\/stores\/([a-z0-9-]{1,60})$/)?.[1];
    if (id && req.method === "PUT") {
      if (tooMany(req)) return send({ error: "slow down" }, 429);
      const doc = clean(await req.json().catch(() => null));
      if (!doc) return send({ error: "bad data" }, 400);
      const old = db.query("SELECT t,doc FROM stores WHERE id=?").get(id) as { t: number; doc: string } | null;
      if (!old && (db.query("SELECT count(*) n FROM stores").get() as { n: number }).n >= 200) return send({ error: "full" }, 409);
      // the newest edit of a store wins, whichever device it reaches us from
      if (!old || (doc.t as number) > old.t) {
        if (old) {
          db.query("INSERT INTO history(id,t,doc) VALUES(?,?,?)").run(id, old.t, old.doc);
          db.exec("DELETE FROM history WHERE n <= (SELECT max(n) FROM history) - 20000");
        }
        db.query("INSERT OR REPLACE INTO stores VALUES(?,?,?)").run(id, doc.t as number, JSON.stringify(doc));
      }
      return send({ ok: true });
    }
    return send({ error: "not found" }, 404);
  },
});
