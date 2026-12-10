// POST /api/ingest
// Receives captures from the extension and stores them in Supabase. Gated by the
// x-app-token header (must equal ACCESS_TOKEN from /api/auth). The Supabase key
// lives only here.
//
// Three kinds:
//   "text"  - generic page text; whitespace-cleaned, always inserted as a new row.
//   "image" - a data URL or an image URL; inserted as a new row.
//   "file"  - a full source file. Carries a stable `file_key`; re-capturing the
//             same file UPSERTS that one row instead of piling up duplicates.
//             Content is stored VERBATIM (never run through cleanText - that would
//             destroy indentation and collapse duplicate lines of code).
import { createHash } from "node:crypto";

export default async function handler(req, res) {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });

  const token = req.headers["x-app-token"];
  if (!token || token !== process.env.ACCESS_TOKEN) {
    return res.status(401).json({ error: "unauthorized" });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }

  const rawRows = Array.isArray(body)
    ? body
    : body && Array.isArray(body.items)
      ? body.items
      : body
        ? [body]
        : [];

  const rows = rawRows
    .filter(
      (r) =>
        r &&
        (r.kind === "text" || r.kind === "image" || r.kind === "file") &&
        typeof r.content === "string" &&
        r.content.length > 0
    )
    .map((r) => {
      const isFile = r.kind === "file";
      // Only generic page text is cleaned. Files and images are stored byte-for-byte.
      const content = (r.kind === "text" ? cleanText(r.content) : r.content).slice(0, 3000000);
      // A file capture must have a stable identity to upsert on; without one it
      // would pile up like text, defeating the whole point, so reject it.
      const fileKey =
        isFile && typeof r.file_key === "string" && r.file_key.trim()
          ? r.file_key.trim().slice(0, 1024)
          : null;
      return {
        site_url: String(r.site_url || "").slice(0, 2000),
        site_title: String(r.site_title || "").slice(0, 500),
        kind: r.kind,
        content,
        file_key: fileKey,
        file_path: isFile ? str(r.file_path, 1024) : null,
        repo: isFile ? str(r.repo, 512) : null,
        ref: isFile ? str(r.ref, 256) : null,
        lang: isFile ? str(r.lang, 64) : null,
        // Hash is the source of truth for the "did this file actually change?"
        // check in the DB trigger. Recompute server-side; ignore any client value.
        content_hash: sha256(content),
      };
    })
    .filter((r) => r.content.length > 0 && !(r.kind === "file" && !r.file_key));

  if (!rows.length) return res.status(400).json({ error: "no_valid_rows" });

  // One request handles both paths. Rows with a file_key upsert on the unique
  // index (the trigger bumps capture_count / updated_at only when the hash
  // changed); rows with file_key = NULL never conflict (NULLs are distinct), so
  // they always insert - exactly the old text/image behaviour.
  const sb = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/page_captures?on_conflict=file_key`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: process.env.SUPABASE_ANON_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_ANON_KEY}`,
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(rows),
    }
  );

  if (!sb.ok) {
    const detail = await sb.text();
    return res.status(502).json({ error: "supabase_error", detail: detail.slice(0, 500) });
  }

  return res.status(200).json({ ok: true, inserted: rows.length });
}

function str(v, max) {
  const s = v == null ? "" : String(v);
  return s ? s.slice(0, max) : null;
}

function sha256(s) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

// Collapse whitespace, drop blank-line runs and consecutive duplicate lines.
// Applied ONLY to kind:"text" (generic page scrapes), never to code files.
function cleanText(raw) {
  const lines = String(raw)
    .replace(/\r/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .split("\n");
  const out = [];
  for (const l of lines) {
    const s = l.replace(/[ \t]+/g, " ").trim();
    if (s === "" && out[out.length - 1] === "") continue;
    if (s !== "" && s === out[out.length - 1]) continue;
    out.push(s);
  }
  return out.join("\n").trim();
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-app-token");
}
