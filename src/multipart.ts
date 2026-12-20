import * as fs from "fs";

/** Triangle mesh read from an STL file: flat xyz arrays, three vertices per triangle. */
export interface Mesh { tri: Float64Array }

/** Read a binary or ASCII STL. */
export function readStl(file: string): Mesh {
  const buf = fs.readFileSync(file);
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + n * 50 === buf.length) {
      const tri = new Float64Array(n * 9);
      for (let i = 0; i < n; i++) {
        const o = 84 + i * 50 + 12;  // skip the normal
        for (let k = 0; k < 9; k++) tri[i * 9 + k] = buf.readFloatLE(o + k * 4);
      }
      return { tri };
    }
  }
  const text = buf.toString("latin1");
  const nums = [...text.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)].flatMap((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
  if (!nums.length || nums.length % 9 || nums.some((v) => !Number.isFinite(v))) throw new Error(`Not a readable STL: ${file}`);
  return { tri: Float64Array.from(nums) };
}

export function bounds(meshes: Mesh[]): { min: number[]; max: number[] } {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes) for (let i = 0; i < m.tri.length; i++) {
    const a = i % 3;
    if (m.tri[i] < min[a]) min[a] = m.tri[i];
    if (m.tri[i] > max[a]) max[a] = m.tri[i];
  }
  return { min, max };
}

function meshXml(m: Mesh, id: number, name: string, off: number[]): string {
  // share identical vertices so the slicer sees a closed mesh
  const index = new Map<string, number>(), verts: string[] = [], tris: string[] = [];
  for (let t = 0; t < m.tri.length / 9; t++) {
    const ids = [0, 1, 2].map((v) => {
      const p = [0, 1, 2].map((a) => (m.tri[t * 9 + v * 3 + a] + off[a]).toFixed(5));
      const key = p.join(",");
      let n = index.get(key);
      if (n === undefined) { n = verts.length; index.set(key, n); verts.push(`<vertex x="${p[0]}" y="${p[1]}" z="${p[2]}"/>`); }
      return n;
    });
    if (ids[0] !== ids[1] && ids[1] !== ids[2] && ids[0] !== ids[2]) tris.push(`<triangle v1="${ids[0]}" v2="${ids[1]}" v3="${ids[2]}"/>`);
  }
  return `<object id="${id}" name="${name}" type="model"><mesh><vertices>${verts.join("")}</vertices><triangles>${tris.join("")}</triangles></mesh></object>`;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Minimal ZIP writer (stored entries), enough for a 3MF the slicer reads. */
export function zipStore(entries: [string, string][]): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content, "utf8"), fname = Buffer.from(name, "utf8"), crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fname.length, 26);
    parts.push(local, fname, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(fname.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, fname);
    offset += 30 + fname.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

/**
 * One 3MF with every part as its own object, each assigned a filament (1-based), positions kept relative to
 * each other (for colour parts exported in register, like an inlay and its body) and the group centred on
 * the bed with its lowest point on the plate.
 */
export function multiPart3mf(parts: { name: string; mesh: Mesh; filament: number; object?: string }[], bedCentre: [number, number]): Buffer {
  const b = bounds(parts.map((p) => p.mesh));
  const off = [bedCentre[0] - (b.min[0] + b.max[0]) / 2, bedCentre[1] - (b.min[1] + b.max[1]) / 2, -b.min[2]];
  const xmlName = (s: string) => s.replace(/[^\w.\- ]/g, "_");
  // Parts that name the same object become volumes of one object (how Bambu Studio stores a multi-colour model).
  // Separate objects that touch, like letters inlaid in a lid, fail the slicer's G-code conflict check.
  const groups: { name: string; members: number[] }[] = [];
  parts.forEach((p, i) => {
    const g = p.object ? groups.find((x) => x.name === p.object) : undefined;
    if (g) g.members.push(i); else groups.push({ name: p.object || p.name, members: [i] });
  });
  const meshes = parts.map((p, i) => meshXml(p.mesh, i + 1, xmlName(p.name), off));
  const objectId = (gi: number) => (groups[gi].members.length === 1 ? groups[gi].members[0] + 1 : parts.length + gi + 1);
  const assemblies = groups.map((g, gi) => g.members.length === 1 ? "" :
    `<object id="${objectId(gi)}" name="${xmlName(g.name)}" type="model"><components>${g.members.map((m) => `<component objectid="${m + 1}"/>`).join("")}</components></object>`).filter(Boolean);
  const model = `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n` +
    `<resources>\n${[...meshes, ...assemblies].join("\n")}\n</resources>\n<build>${groups.map((_, gi) => `<item objectid="${objectId(gi)}"/>`).join("")}</build>\n</model>`;
  const settings = `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${groups.map((g, gi) => {
    const first = parts[g.members[0]];
    const volumes = g.members.length === 1 ? "" : g.members.map((m) => `<part id="${m + 1}" subtype="normal_part"><metadata key="name" value="${xmlName(parts[m].name)}"/><metadata key="extruder" value="${parts[m].filament}"/></part>`).join("");
    return `  <object id="${objectId(gi)}"><metadata key="name" value="${xmlName(g.name)}"/><metadata key="extruder" value="${first.filament}"/>${volumes}</object>`;
  }).join("\n")}\n</config>`;
  return zipStore([
    ["[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`],
    ["3D/3dmodel.model", model],
    ["Metadata/model_settings.config", settings],
  ]);
}

/** Centre of the printable area from a machine preset ("0x0","256x0",...), default 128,128. */
export function bedCentre(machine: any): [number, number] {
  const pts = ([] as string[]).concat(machine?.printable_area ?? []).map((s) => String(s).split("x").map(Number))
    .filter((p) => p.length === 2 && p.every(Number.isFinite));
  if (!pts.length) return [128, 128];
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}
