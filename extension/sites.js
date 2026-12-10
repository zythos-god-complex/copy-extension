// Shared, DOM-free site-recipe registry. Loaded both as a content script (into
// the page's isolated world) and into the service worker via importScripts, so
// it must only touch globals that exist in both: it attaches `Sites` to the
// global object and uses the URL API (available in both contexts).
//
// Sites.match(href) recognises the big code hosts and turns a "view this file"
// URL into the file's RAW URL plus a stable identity, so the extension can fetch
// the whole file in the background instead of scraping a half-rendered,
// virtualised editor. Returns null for anything it doesn't recognise; the content
// script then decides whether to scroll-stitch the DOM or fall back to plain text.
(function (root) {
  "use strict";

  // filename extension -> highlight.js-compatible language id (also used by the viewer).
  const LANGS = {
    js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
    py: "python", pyw: "python", rb: "ruby", go: "go", rs: "rust",
    java: "java", kt: "kotlin", kts: "kotlin", scala: "scala", swift: "swift",
    c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp",
    cs: "csharp", php: "php", pl: "perl", pm: "perl", lua: "lua", r: "r",
    sh: "bash", bash: "bash", zsh: "bash", fish: "bash", ps1: "powershell",
    html: "xml", htm: "xml", xml: "xml", svg: "xml", vue: "xml",
    css: "css", scss: "scss", sass: "scss", less: "less",
    json: "json", jsonc: "json", yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini",
    md: "markdown", markdown: "markdown", sql: "sql", graphql: "graphql", gql: "graphql",
    dockerfile: "dockerfile", makefile: "makefile", mk: "makefile",
    dart: "dart", ex: "elixir", exs: "elixir", erl: "erlang", clj: "clojure",
    hs: "haskell", ml: "ocaml", fs: "fsharp", vb: "vbnet", groovy: "groovy",
    proto: "protobuf", tf: "terraform", hcl: "terraform", env: "bash",
    txt: "plaintext", csv: "plaintext", log: "plaintext",
  };

  function langFromPath(path) {
    const name = String(path || "").split("/").pop() || "";
    const lower = name.toLowerCase();
    if (lower === "dockerfile") return "dockerfile";
    if (lower === "makefile") return "makefile";
    const dot = name.lastIndexOf(".");
    if (dot < 0) return "plaintext";
    return LANGS[name.slice(dot + 1).toLowerCase()] || "plaintext";
  }

  function fileName(path) {
    const segs = String(path || "").split("/").filter(Boolean);
    return segs.length ? segs[segs.length - 1] : String(path || "");
  }

  // A stable, ref-less key so the SAME file (whatever branch/commit you viewed it
  // on, with or without line anchors or query params) maps to one record.
  function keyFor(host, repo, path) {
    return `${host}/${repo}:${path}`;
  }

  // Generic fallback identity for pages we have no recipe for: the URL with its
  // hash and query stripped. Lets a scroll-stitched file still dedupe on re-visit.
  function genericFileKey(href) {
    try {
      const u = new URL(href);
      return `${u.host}${u.pathname}`;
    } catch {
      return String(href || "").split(/[?#]/)[0];
    }
  }

  // Each recipe returns the file descriptor or null.
  function matchGitHub(u) {
    if (!/^(www\.)?github\.com$/.test(u.host)) return null;
    // /{owner}/{repo}/blob/{ref}/{path...}
    const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
    if (!m) return null;
    const [, owner, repo, ref, path] = m;
    const full = `${owner}/${repo}`;
    return build("github.com", full, decodeURIComponent(ref), decodeURIComponent(path),
      `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path}`);
  }

  function matchGitLab(u) {
    // Works on gitlab.com AND self-hosted GitLab: the "/-/blob/" marker is the tell.
    // Namespace can be nested: {group}/{sub}/{repo}/-/blob/{ref}/{path}
    const idx = u.pathname.indexOf("/-/blob/");
    if (idx < 0) return null;
    const project = u.pathname.slice(1, idx); // "group/.../repo"
    const rest = u.pathname.slice(idx + "/-/blob/".length);
    const slash = rest.indexOf("/");
    if (slash < 0) return null;
    const ref = rest.slice(0, slash);
    const path = rest.slice(slash + 1);
    if (!project || !path) return null;
    return build(u.host, project, decodeURIComponent(ref), decodeURIComponent(path),
      `${u.origin}/${project}/-/raw/${ref}/${path}`);
  }

  function matchGitea(u) {
    // Gitea / Forgejo / Codeberg (self-hostable): "/src/{branch|commit|tag}/{ref}/{path}".
    const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/src\/(branch|commit|tag)\/([^/]+)\/(.+)$/);
    if (!m) return null;
    const [, owner, repo, kind, ref, path] = m;
    const full = `${owner}/${repo}`;
    return build(u.host, full, decodeURIComponent(ref), decodeURIComponent(path),
      `${u.origin}/${owner}/${repo}/raw/${kind}/${ref}/${path}`);
  }

  function matchBitbucket(u) {
    if (u.host !== "bitbucket.org") return null;
    // /{ws}/{repo}/src/{ref}/{path...}
    const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/src\/([^/]+)\/(.+)$/);
    if (!m) return null;
    const [, ws, repo, ref, path] = m;
    const full = `${ws}/${repo}`;
    return build(u.host, full, decodeURIComponent(ref), decodeURIComponent(path),
      `https://bitbucket.org/${ws}/${repo}/raw/${ref}/${path}`);
  }

  function build(host, repo, ref, path, rawUrl) {
    return {
      isFile: true,
      host,
      repo,
      ref,
      file_path: path,
      file_name: fileName(path),
      lang: langFromPath(path),
      rawUrl,
      file_key: keyFor(host, repo, path),
    };
  }

  const RECIPES = [matchGitHub, matchGitLab, matchGitea, matchBitbucket];

  function match(href) {
    let u;
    try { u = new URL(href); } catch { return null; }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    for (const recipe of RECIPES) {
      const r = recipe(u);
      if (r) return r;
    }
    return null;
  }

  root.Sites = { match, langFromPath, fileName, genericFileKey };
})(typeof self !== "undefined" ? self : globalThis);
