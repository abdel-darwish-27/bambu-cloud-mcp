import { z } from "zod";
import { execFile } from "child_process";
import { privateCwd, toolPath } from "../child-env.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { lastSegment, resolveOutDir, safeFileName, writeFileAtomic } from "../local-files.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Printables.com sits behind Cloudflare, which rejects Node's built-in fetch TLS fingerprint;
// curl with the browser Origin/Referer headers and a real User-Agent is accepted. The GraphQL
// schema is not published and introspection is off, so the queries below ask only for fields
// verified against the live API.
const API = "https://api.printables.com/graphql/";
const MEDIA = "https://media.printables.com/";
const MODEL_PAGE = "https://www.printables.com/model/";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] as Content[] });

// ------------------------------------------------------------------ HTTP (injectable for tests)

export type PrintablesTransport = {
  /** POST a GraphQL document; returns the HTTP status and the parsed JSON body (or {} on parse failure). */
  graphql: (query: string, variables?: Record<string, unknown>) => Promise<{ status: number; json: any }>;
  /** GET a URL (a download link); returns the HTTP status and the raw body. */
  fetch: (url: string) => Promise<{ status: number; body: Buffer }>;
  /** Fetch an image URL and shrink it to an MCP image block, or null if it cannot be shown. */
  image: (url: string) => Promise<Content | null>;
};

// cmd may be a thunk so a missing program (toolPath throws) comes back as a failed run, not a rejection
function run(cmd: string | (() => string), args: string[], timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    let bin: string;
    try { bin = typeof cmd === "function" ? cmd() : cmd; } catch (e) { return resolve({ code: 127, out: "", err: (e as Error).message }); }
    execFile(bin, args, { cwd: privateCwd(), timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (e, stdout, stderr) => {
      const code = e ? (typeof (e as any).code === "number" ? (e as any).code : 1) : 0;
      resolve({ code, out: stdout || "", err: stderr || "" });
    });
  });
}

function curl(url: string, headers: Record<string, string> = {}, body?: string, maxBytes = 50_000_000): Promise<{ status: number; body: Buffer; type: string }> {
  return new Promise((resolve) => {
    const args = ["-s", "-L", "-m", "60", "-A", USER_AGENT, "-w", "\n%{http_code} %{content_type}", url];
    for (const [k, v] of Object.entries(headers)) args.push("-H", `${k}: ${v}`);
    if (body !== undefined) args.push("-X", "POST", "-d", body);
    execFile(toolPath("curl"), args, { encoding: "buffer", cwd: privateCwd(), maxBuffer: maxBytes }, (_e, stdout) => {
      const buf = stdout as unknown as Buffer;
      const nl = buf.lastIndexOf(0x0a);
      const tail = buf.subarray(nl + 1).toString().split(" ");
      resolve({ status: parseInt(tail[0] || "0", 10), type: (tail[1] || "").split(";")[0], body: buf.subarray(0, nl) });
    });
  });
}

function imageFile(p: string): Content {
  const ext = path.extname(p).toLowerCase();
  return { type: "image", data: fs.readFileSync(p).toString("base64"), mimeType: ext === ".png" ? "image/png" : "image/jpeg" };
}

const defaultTransport = (): PrintablesTransport => ({
  graphql: async (query, variables = {}) => {
    const r = await curl(API, {
      "Content-Type": "application/json",
      Accept: "application/json",
      Origin: "https://www.printables.com",
      Referer: "https://www.printables.com/",
    }, JSON.stringify({ query, variables }));
    let json: any = {};
    try { json = JSON.parse(r.body.toString()); } catch { /* keep {} */ }
    return { status: r.status, json };
  },
  fetch: async (url) => {
    const r = await curl(url, {}, undefined, 500_000_000);
    return { status: r.status, body: r.body };
  },
  image: async (url) => {
    const r = await curl(url, {}, undefined, 20_000_000);
    if (r.status !== 200 || r.body.length < 100) return null;
    const tmp = path.join(os.tmpdir(), `bambu_pimg_${process.pid}_${Date.now()}`);
    fs.writeFileSync(tmp, r.body);
    const out = `${tmp}.jpg`;
    const f = await run(() => toolPath("ffmpeg"), ["-loglevel", "error", "-y", "-i", tmp, "-vf", "scale='min(640,iw)':-2", "-q:v", "4", out], 30000);
    fs.rmSync(tmp, { force: true });
    if (f.code === 0 && fs.existsSync(out)) {
      const img = imageFile(out);
      fs.rmSync(out, { force: true });
      return img;
    }
    // ffmpeg unavailable: serve the original JPEG as-is so pictures still work without it
    if (r.type === "image/jpeg") return { type: "image", data: r.body.toString("base64"), mimeType: "image/jpeg" };
    return null;
  },
});

// ------------------------------------------------------------------ queries (verified live)

const SEARCH_QUERY = `
query SearchModels($query: String!, $limit: Int!, $ordering: SearchChoicesEnum) {
  searchPrints2(query: $query, printType: print, limit: $limit, ordering: $ordering) {
    totalCount
    items {
      id name slug nsfw likesCount downloadCount makesCount datePublished
      license { name abbreviation }
      user { publicUsername handle }
      image { filePath }
    }
  }
}
`;

const MODEL_QUERY = `
query PrintProfile($id: ID!) {
  print(id: $id) {
    id name slug summary description nsfw
    ratingAvg ratingCount likesCount downloadCount makesCount commentCount
    printDuration numPieces weight
    datePublished
    license { id name abbreviation }
    user { publicUsername handle }
    category { path { name nameEn } }
    tags { name }
    image { filePath }
    images { filePath }
    filesType
    stls { id name fileSize filePreviewPath }
    slas { id name fileSize filePreviewPath }
    otherFiles { id name fileSize filePreviewPath }
  }
}
`;

const DOWNLOAD_MUTATION = `
mutation GetDownloadLink($printId: ID!, $files: [DownloadFileInput]) {
  getDownloadLink(printId: $printId, source: model_detail, files: $files) {
    ok
    errors { field messages }
    output { link ttl }
  }
}
`;

// ------------------------------------------------------------------ pure helpers (exported for tests)

/** A numeric id, or the numeric id inside a printables.com/model/<id> link. */
export function parseModelId(input: string): string | null {
  const s = (input || "").trim();
  if (/^\d+$/.test(s)) return s;
  const m = s.match(/\/model\/(\d+)(?:[-/?#]|$)/);
  return m ? m[1] : null;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "?";
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export type DownloadFile = { id: string; name: string; fileType: "stl" | "sla" | "other" };
const LIST_TYPES: ["stls" | "slas" | "otherFiles", DownloadFile["fileType"]][] = [
  ["stls", "stl"], ["slas", "sla"], ["otherFiles", "other"],
];

/**
 * The files a download should fetch: with file_ids, exactly those (any type); without, every
 * STL plus 3MF/STEP files from the "other files" list.
 */
const DOWNLOAD_EXTS = [".stl", ".3mf", ".step", ".stp", ".obj"];

export function pickDownloadFiles(model: any, fileIds: string[]): DownloadFile[] {
  const wanted = new Set(fileIds.map(String));
  const out: DownloadFile[] = [];
  for (const [key, fileType] of LIST_TYPES) {
    for (const f of (model?.[key] ?? [])) {
      const id = String(f.id);
      const name = f.name ?? `${id}.bin`;
      if (fileIds.length && !wanted.has(id)) continue;
      if (!fileIds.length) {
        if (fileType === "sla") continue; // not STL/3MF/STEP
        if (fileType === "other" && !/\.(3mf|step|stp)$/i.test(name)) continue;
        if (fileType === "stl" && !/\.stl$/i.test(name)) continue;
      }
      out.push({ id, name, fileType });
    }
  }
  return out;
}

export function stripHtml(s: string): string {
  return (s || "")
    .replace(/<(\/?(p|div|li|ul|ol|h[1-6])|br)\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, "-")
    .replace(/&ndash;/gi, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const licenceOf = (m: any) => {
  const l = m?.license;
  if (!l) return "not declared";
  return l.abbreviation ? `${l.name} (${l.abbreviation})` : l.name;
};

function searchLines(hits: any[]): string[] {
  return hits.map((h: any, i: number) =>
    `${i + 1}. ${h.name} (id ${h.id}) by ${h.user?.publicUsername ?? "unknown"}: ` +
    `${h.likesCount ?? 0} likes, ${h.downloadCount ?? 0} downloads, ${h.makesCount ?? 0} makes, ${licenceOf(h)}\n   ${MODEL_PAGE}${h.id}`);
}

function fileLines(model: any): string[] {
  const lines: string[] = [];
  for (const [key, label] of [["stls", "STL"], ["slas", "SLA"], ["otherFiles", "Other"]] as const) {
    for (const f of (model?.[key] ?? [])) {
      lines.push(`- ${f.name} (${formatBytes(f.fileSize)}, id ${f.id}, ${label})`);
    }
  }
  return lines;
}

// ------------------------------------------------------------------ tools

export function registerPrintablesTools(server: McpServer, http: PrintablesTransport = defaultTransport()): void {
  server.tool(
    "printables_search",
    "Search Printables.com models. Returns titles, ids, creators, likes/downloads/makes, licenses and cover images. Use printables_model for details and files, printables_download to fetch files.",
    {
      query: z.string().describe("Search terms, e.g. 'oura ring sizer'"),
      limit: z.number().int().min(1).max(50).optional().describe("Default 6"),
      sort: z.enum(["best_match", "popular", "latest", "rating", "makes_count"]).optional()
        .describe("best_match (relevance, default), popular (most downloaded), latest (newest), rating (highest rated), makes_count (most makes)"),
      images: z.boolean().optional().describe("Include cover images (default true)"),
    },
    async ({ query, limit, sort, images }) => {
      const r = await http.graphql(SEARCH_QUERY, { query, limit: limit ?? 6, ordering: sort ?? "best_match" });
      if (r.status !== 200) return text(`Printables search failed: HTTP ${r.status}`);
      if (r.json?.errors) return text(`Printables rejected the search: ${r.json.errors[0]?.message ?? "unknown error"}`);
      const data = r.json?.data?.searchPrints2;
      const hits: any[] = (data?.items ?? []).filter((h: any) => h.nsfw !== true);
      const content: Content[] = [{
        type: "text",
        text: `${data?.totalCount ?? hits.length} results for "${query}":\n${searchLines(hits).join("\n")}`,
      }];
      if (images !== false) {
        for (const h of hits) {
          if (!h.image?.filePath) continue;
          const img = await http.image(MEDIA + h.image.filePath);
          if (img) content.push(img);
        }
      }
      return { content };
    },
  );

  server.tool(
    "printables_model",
    "Show a Printables.com model: description, license, tags, print settings, every file with sizes, and pictures. Takes the id from printables_search or a printables.com/model/<id> link.",
    { id: z.string().describe("Model id from printables_search or a printables.com/model/<id> link"), images: z.boolean().optional() },
    async ({ id, images }) => {
      const mid = parseModelId(id);
      if (!mid) return text(`Could not read a model id from "${id}". Use a numeric id or a printables.com/model/<id> link.`);
      const r = await http.graphql(MODEL_QUERY, { id: mid });
      if (r.status !== 200) return text(`Printables model ${mid}: HTTP ${r.status}`);
      if (r.json?.errors) return text(`Printables rejected the request: ${r.json.errors[0]?.message ?? "unknown error"}`);
      const m: any = r.json?.data?.print;
      if (!m) return text(`Printables model ${mid} was not found.`);
      const category = (m.category?.path ?? []).map((c: any) => c.nameEn ?? c.name).join(" > ");
      const settings = [
        m.printDuration ? `~${Math.round(m.printDuration / 60)} min` : null,
        m.weight ? `${m.weight} g` : null,
        m.numPieces ? `${m.numPieces} pieces` : null,
      ].filter(Boolean).join(", ");
      const rating = m.ratingAvg != null && m.ratingAvg !== "0" ? ` Rating ${m.ratingAvg}/5.` : "";
      const lines = [
        `${m.name} (id ${m.id}) by ${m.user?.publicUsername ?? "unknown"}`,
        `License: ${licenceOf(m)}. ${m.likesCount ?? 0} likes, ${m.downloadCount ?? 0} downloads, ${m.makesCount ?? 0} makes.${rating}`,
        ...(m.tags?.length ? [`Tags: ${m.tags.map((t: any) => t.name).join(", ")}`] : []),
        ...(category ? [`Category: ${category}`] : []),
        ...(settings ? [`Print settings: ${settings}`] : []),
        "",
        stripHtml(m.description || m.summary || "").slice(0, 1500) || "(no description)",
        "",
        `Files:\n${fileLines(m).join("\n") || "(none listed)"}`,
        "",
        `${MODEL_PAGE}${m.id}`,
      ];
      const content: Content[] = [{ type: "text", text: lines.join("\n") }];
      if (images !== false) {
        const pics = [m.image, ...(m.images ?? [])].filter(Boolean).map((p: any) => p.filePath).filter(Boolean).slice(0, 4);
        for (const fp of pics) {
          const img = await http.image(MEDIA + fp);
          if (img) content.push(img);
        }
      }
      return { content };
    },
  );

  server.tool(
    "printables_download",
    "Download STL, 3MF and STEP files for a Printables.com model to this computer. Downloads currently require Printables' browser Turnstile check, which this server cannot pass, so the tool normally returns the model page URL for a manual download instead; if Printables lifts that check it downloads the files directly.",
    {
      id: z.string().describe("Model id from printables_search or a printables.com/model/<id> link"),
      file_ids: z.array(z.string()).optional().describe("Download only these file ids (from printables_model). Omit to download every STL/3MF/STEP file."),
      out_dir: z.string().optional().describe("Must be under the work folder (~/.bambu-mcp/work, BAMBU_WORK_DIR). Default ~/.bambu-mcp/work/printables"),
    },
    async ({ id, file_ids, out_dir }) => {
      const mid = parseModelId(id);
      if (!mid) return text(`Could not read a model id from "${id}". Use a numeric id or a printables.com/model/<id> link.`);
      const r = await http.graphql(MODEL_QUERY, { id: mid });
      if (r.status !== 200) return text(`Printables model ${mid}: HTTP ${r.status}`);
      const m: any = r.json?.data?.print;
      if (!m) return text(`Printables model ${mid} was not found.`);
      const files = pickDownloadFiles(m, file_ids ?? []);
      if (!files.length) {
        return text(file_ids
          ? `None of the given file_ids belong to model ${mid} as a downloadable file. See printables_model for the file list.`
          : `Model ${mid} has no STL/3MF/STEP files to download. See printables_model for the file list.`);
      }
      let dir: string;
      try { dir = resolveOutDir(out_dir, "printables"); } catch (e: any) { return text(e.message); }
      fs.mkdirSync(dir, { recursive: true });
      const saved: string[] = [];
      const skipped: string[] = [];
      for (const f of files) {
        const base = lastSegment(f.name);
        const ext = path.extname(base).toLowerCase();
        if (!DOWNLOAD_EXTS.includes(ext)) {
          skipped.push(`${f.name} (file type not allowed)`);
          continue;
        }
        let fname: string;
        try { fname = safeFileName(base); } catch {
          try { fname = safeFileName(`${f.id}${ext}`); } catch {
            skipped.push(`${f.name} (unsafe file name)`);
            continue;
          }
        }
        const dl = await http.graphql(DOWNLOAD_MUTATION, { printId: mid, files: [{ fileType: f.fileType, ids: [f.id] }] });
        const out = dl.json?.data?.getDownloadLink;
        if (!out?.ok) {
          const msg = out?.errors?.[0]?.messages?.[0] ?? "unknown error";
          if (msg === "turnstile_verification_failed") {
            return text(`Printables only issues download links after a Cloudflare Turnstile check in a browser, which this server cannot pass, so the ${files.length} file(s) were not downloaded. Open the model page and download manually:\n${MODEL_PAGE}${mid}`);
          }
          return text(`Printables refused the download for ${f.name}: ${msg}`);
        }
        const link = out.output?.link;
        if (!link) return text(`Printables returned no download link for ${f.name}.`);
        const d = await http.fetch(link);
        if (d.status !== 200) return text(`Download failed for ${f.name}: HTTP ${d.status}`);
        try {
          await writeFileAtomic(path.join(dir, fname), (tmp) => fs.promises.writeFile(tmp, d.body), { replace: true });
        } catch (e: any) {
          skipped.push(`${f.name} (${e.message})`);
          continue;
        }
        saved.push(`${fname} (${formatBytes(d.body.length)})`);
      }
      const note = skipped.length ? `\nskipped: ${skipped.join("; ")}` : "";
      return text(saved.length ? `Downloaded to ${dir}:\n${saved.join("\n")}${note}` : `Nothing downloaded${note}`);
    },
  );
}
