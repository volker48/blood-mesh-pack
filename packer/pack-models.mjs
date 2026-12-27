import { parseGlb } from "./read-model.mjs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { brotliCompressSync, constants as zc, gzipSync } from "node:zlib";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "in-dir": { type: "string", default: "." },
    out: { type: "string", default: "models.bin" },
    manifest: { type: "string" },
    finishes: { type: "string" },
  },
});
const dir = values["in-dir"];
const outputs = ["", ".br", ".gz"].map((suffix) => resolve(values.out + suffix));
if (values.manifest && outputs.includes(resolve(values.manifest))) {
  throw new Error("Output would overwrite " + values.manifest);
}
const manifest =
  values.manifest === undefined ? {} : JSON.parse(await readFile(values.manifest, "utf8"));
if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
  throw new Error("Expected a manifest object");
const finishes = values.finishes?.split(",").map((name) => name.trim()) ??
  manifest.finishes ?? ["Matte", "Gloss", "Metal", "Glass", "Emissive"];
if (
  !Array.isArray(finishes) ||
  !finishes.length ||
  finishes.length > 32 ||
  finishes.some((name) => typeof name !== "string" || !name.trim() || name.endsWith("Tint")) ||
  new Set(finishes).size !== finishes.length
) {
  throw new Error("Expected 1–32 unique finish names without the Tint suffix");
}
const entries =
  manifest.models === undefined
    ? (await readdir(dir))
        .filter((name) => /\.glb$/i.test(name))
        .sort()
        .map((file) => ({ key: file.slice(0, -4), file }))
    : manifest.models;
if (!Array.isArray(entries) || !entries.length) throw new Error("Expected one or more models");
const keys = new Set();
const parsed = [];
for (const entry of entries) {
  const { key, file = key + ".glb", markers = [] } = entry;
  if (typeof key !== "string" || !key.trim() || keys.has(key))
    throw new Error("Missing or duplicate model key: " + key);
  keys.add(key);
  if (
    !Array.isArray(markers) ||
    !markers.every(
      (p) =>
        Array.isArray(p) &&
        p.length === 3 &&
        p.every((x) => Number.isFinite(x) && Number.isFinite(Math.fround(x))),
    )
  ) {
    throw new Error("Invalid markers for " + key);
  }
  const path = resolve(dir, file);
  if (outputs.includes(path)) throw new Error("Output would overwrite " + path);
  try {
    parsed.push(await parseGlb(path, key, finishes, markers));
  } catch (cause) {
    throw new Error("Cannot pack " + path, { cause });
  }
}

// Lay out binary chunks aligned to 4 bytes
const chunks = [];
let offset = 0;
const pushChunk = (typed) => {
  const bytes = Buffer.from(typed.buffer, typed.byteOffset, typed.byteLength);
  const start = offset;
  chunks.push(bytes);
  offset += bytes.length;
  const pad = (4 - (offset & 3)) & 3;
  if (pad) {
    chunks.push(Buffer.alloc(pad));
    offset += pad;
  }
  return start;
};

let totalParts = 0;
let totalVerts = 0;
let totalTris = 0;

function encodePosPlanar(qPos, vCount) {
  const out = new Uint8Array(vCount * 6);
  let px = 0,
    py = 0,
    pz = 0;
  for (let i = 0; i < vCount; i++) {
    const x = qPos[i * 3],
      y = qPos[i * 3 + 1],
      z = qPos[i * 3 + 2];
    const dx = ((x - px) << 16) >> 16;
    const dy = ((y - py) << 16) >> 16;
    const dz = ((z - pz) << 16) >> 16;
    px = x;
    py = y;
    pz = z;
    const zx = ((dx << 1) ^ (dx >> 31)) & 0xffff;
    const zy = ((dy << 1) ^ (dy >> 31)) & 0xffff;
    const zz = ((dz << 1) ^ (dz >> 31)) & 0xffff;
    out[i] = zx & 0xff;
    out[vCount + i] = zx >>> 8;
    out[vCount * 2 + i] = zy & 0xff;
    out[vCount * 3 + i] = zy >>> 8;
    out[vCount * 4 + i] = zz & 0xff;
    out[vCount * 5 + i] = zz >>> 8;
  }
  return out;
}

function encodeNormPlanar(norm, vCount) {
  const out = new Uint8Array(vCount * 3);
  let px = 0,
    py = 0,
    pz = 0;
  for (let i = 0; i < vCount; i++) {
    const x = norm[i * 3],
      y = norm[i * 3 + 1],
      z = norm[i * 3 + 2];
    const dx = ((x - px) << 24) >> 24;
    const dy = ((y - py) << 24) >> 24;
    const dz = ((z - pz) << 24) >> 24;
    px = x;
    py = y;
    pz = z;
    out[i] = ((dx << 1) ^ (dx >> 31)) & 0xff;
    out[vCount + i] = ((dy << 1) ^ (dy >> 31)) & 0xff;
    out[vCount * 2 + i] = ((dz << 1) ^ (dz >> 31)) & 0xff;
  }
  return out;
}

function encodeColPlanar(col, vCount) {
  const out = new Uint8Array(vCount * 4);
  let pr = 0,
    pg = 0,
    pb = 0,
    pt = 0;
  for (let i = 0; i < vCount; i++) {
    const r = col[i * 4],
      g = col[i * 4 + 1],
      b = col[i * 4 + 2],
      t = col[i * 4 + 3];
    out[i] = (r - pr) & 0xff;
    out[vCount + i] = (g - pg) & 0xff;
    out[vCount * 2 + i] = (b - pb) & 0xff;
    out[vCount * 3 + i] = (t - pt) & 0xff;
    pr = r;
    pg = g;
    pb = b;
    pt = t;
  }
  return out;
}

function encodeIdxPlanar(idx, iCount, idx32) {
  if (!idx32) {
    const out = new Uint8Array(iCount * 2);
    let prev = 0;
    for (let i = 0; i < iCount; i++) {
      const v = idx[i];
      const d = ((v - prev) << 16) >> 16;
      prev = v;
      const zz = ((d << 1) ^ (d >> 31)) & 0xffff;
      out[i] = zz & 0xff;
      out[iCount + i] = zz >>> 8;
    }
    return out;
  }
  const out = new Uint8Array(iCount * 4);
  let prev = 0;
  for (let i = 0; i < iCount; i++) {
    const v = idx[i];
    const d = (v - prev) | 0;
    prev = v;
    const zz = ((d << 1) ^ (d >> 31)) >>> 0;
    out[i] = zz & 0xff;
    out[iCount + i] = (zz >>> 8) & 0xff;
    out[iCount * 2 + i] = (zz >>> 16) & 0xff;
    out[iCount * 3 + i] = (zz >>> 24) & 0xff;
  }
  return out;
}

const metaModels = parsed.map((m) => ({
  key: m.key,
  markers: m.markers,
  min: m.min,
  max: m.max,
  nodes: m.nodes,
  parts: m.parts.map((p) => {
    totalParts++;
    totalVerts += p.vCount;
    totalTris += p.iCount / 3;
    const posOff = pushChunk(encodePosPlanar(p.qPos, p.vCount));
    const normOff = pushChunk(encodeNormPlanar(p.norm, p.vCount));
    const colOff = pushChunk(encodeColPlanar(p.col, p.vCount));
    const idxOff = pushChunk(encodeIdxPlanar(p.idx, p.iCount, p.idx32));
    return {
      node: p.node,
      layer: p.layer,
      tinted: p.tinted,
      vCount: p.vCount,
      iCount: p.iCount,
      idx32: p.idx32,
      min: p.min,
      max: p.max,
      posOff,
      normOff,
      colOff,
      idxOff,
    };
  }),
}));

const jsonBuf = Buffer.from(JSON.stringify({ v: 2, finishes, models: metaModels }), "utf8");
const jsonPad = (4 - (jsonBuf.length & 3)) & 3;
const header = Buffer.alloc(8);
header.write("CCMP", 0, "ascii");
header.writeUInt32LE(jsonBuf.length, 4);

const full = Buffer.concat([header, jsonBuf, Buffer.alloc(jsonPad), ...chunks]);
const br = brotliCompressSync(full, {
  params: { [zc.BROTLI_PARAM_QUALITY]: 11, [zc.BROTLI_PARAM_LGWIN]: 22 },
});
const gz = gzipSync(full, { level: 9 });
await Promise.all([
  writeFile(`${values.out}`, full),
  writeFile(`${values.out}.br`, br),
  writeFile(`${values.out}.gz`, gz),
]);

console.log(
  `Packed ${parsed.length} models v2 (${totalParts} merged parts, ${totalVerts} verts, ${Math.round(totalTris)} tris):`,
);
console.log(
  `  ${values.out} raw=${(full.length / 1024 / 1024).toFixed(2)} MB | gzip=${(gz.length / 1024 / 1024).toFixed(2)} MB | brotli-q11=${(br.length / 1024 / 1024).toFixed(2)} MB`,
);
