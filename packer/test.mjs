import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

function triangle() {
  const bin = Buffer.alloc(80);
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1].forEach((x, i) =>
    bin.writeFloatLE(x, i * 4),
  );
  [0, 1, 2].forEach((x, i) => bin.writeUInt16LE(x, 72 + i * 2));
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "triangle.01", translation: [1, 2, 3] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ name: "GlassTint" }],
    buffers: [{ byteLength: 80 }],
    bufferViews: [
      { buffer: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 36 },
      { buffer: 0, byteOffset: 72, byteLength: 6 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        type: "VEC3",
        count: 3,
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      { bufferView: 1, componentType: 5126, type: "VEC3", count: 3 },
      { bufferView: 2, componentType: 5123, type: "SCALAR", count: 3 },
    ],
  });
  const meta = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4));
  const header = Buffer.alloc(20);
  header.write("glTF");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + meta.length + bin.length, 8);
  header.writeUInt32LE(meta.length, 12);
  header.write("JSON", 16);
  const chunk = Buffer.alloc(8);
  chunk.writeUInt32LE(bin.length, 0);
  chunk.write("BIN", 4);
  return Buffer.concat([header, meta, chunk, bin]);
}

const dir = await mkdtemp(join(tmpdir(), "mesh-pack-"));
try {
  const script = fileURLToPath(new URL("./pack-models.mjs", import.meta.url));
  const pack = (...args) =>
    execFileSync(process.execPath, [script, "--in-dir", dir, "--out", "mesh.bin", ...args], {
      cwd: dir,
      stdio: "pipe",
    });
  const output = join(dir, "mesh.bin");
  const metadata = (bytes) => JSON.parse(bytes.toString("utf8", 8, 8 + bytes.readUInt32LE(4)));
  const glb = triangle();
  await writeFile(join(dir, "sample.glb"), glb);
  pack();
  assert.equal(metadata(await readFile(output)).models[0].key, "sample");
  const markers = [[1, 2, 3]];
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({ models: [{ key: "unit", file: "sample.glb", markers }] }),
  );
  pack("--manifest", "manifest.json", "--finishes", "Matte,Glass");
  const bytes = await readFile(output);
  assert.equal(bytes.toString("latin1", 0, 4), "CCMP");
  const meta = metadata(bytes);
  assert.equal(meta.v, 2);
  assert.deepEqual(meta.finishes, ["Matte", "Glass"]);
  const [model] = meta.models;
  assert.equal(model.key, "unit");
  assert.deepEqual(model.markers, markers);
  assert.deepEqual(model.nodes["triangle.01"], [
    [1, 2, 3],
    [2, 3, 3],
  ]);
  const [part] = model.parts;
  assert.equal(part.layer, "clear");
  assert.equal(part.tinted, true);
  assert.deepEqual([part.vCount, part.iCount, part.idx32], [3, 3, false]);
  assert.deepEqual([part.posOff, part.normOff, part.colOff, part.idxOff], [0, 20, 32, 44]);
  const data = bytes.subarray(8 + Math.ceil(bytes.readUInt32LE(4) / 4) * 4);
  assert.deepEqual(
    [...data],
    [
      253, 3, 4, 255, 0, 0, 253, 0, 3, 255, 0, 0, 253, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 254,
      0, 0, 0, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 33, 0, 0, 0, 2, 2, 0, 0, 0, 0, 0,
    ],
  );
  assert.deepEqual(gunzipSync(await readFile(output + ".gz")), bytes);
  assert.deepEqual(brotliDecompressSync(await readFile(output + ".br")), bytes);
  const fixture = new URL("../testdata/triangle.ccmp", import.meta.url);
  assert.deepEqual(await readFile(fixture), bytes);
  assert.throws(() => pack("--finishes", "Matte"), /Unknown material/);
  glb.writeUInt16LE(3, glb.length - 4);
  await writeFile(join(dir, "sample.glb"), glb);
  assert.throws(() => pack(), /Inconsistent triangle data/);
  console.log("Mesh packer smoke test passed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
