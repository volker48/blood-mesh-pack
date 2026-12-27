# Mesh Pack

Pack static GLB meshes into a quantized CCMP bundle with Node.js 20+ and decode
the bytes with Blood 0.0.24. Both components use only their standard libraries.

## Pack models

```sh
node packer/pack-models.mjs --in-dir ./models --out shapes.bin
```

The CLI scans one directory in filename order and uses each filename without
its extension as the model key. The defaults are the current directory and
`models.bin`. It writes the raw bundle and two compressed copies with `.br` and
`.gz` suffixes. The output directory must exist.

For explicit ordering, keys, or model-space marker coordinates, save a manifest
such as this one as `shapes.json`.

```json
{
  "finishes": ["Matte", "Metal", "Glass"],
  "models": [
    { "key": "unit", "file": "triangle.glb", "markers": [[1, 2, 3]] },
    { "key": "sphere" }
  ]
}
```

```sh
node packer/pack-models.mjs --in-dir ./models --manifest shapes.json --out shapes.bin
```

Each unique key defaults to `<key>.glb` under `--in-dir`. Manifest and output
paths resolve from the working directory. Omit `models` for directory scanning.
Use `--finishes Matte,Metal,Glass` to override the manifest list. The default
order is Matte, Gloss, Metal, Glass, Emissive. List 1–32 unique names.
An unnamed or missing material uses the first finish. Named materials must
match a finish exactly, optionally followed by `Tint` (for example, `MetalTint`).
Glass and materials with alpha mode BLEND use the clear layer. Emissive uses
the emissive layer unless clear. All other parts are opaque.

### Input limits

Use GLB 2.0 with a single embedded buffer and triangle primitives in the
default scene. Supply float VEC3 positions and normals. Unsigned indices and
linear RGB or RGBA vertex colors (float or normalized unsigned byte/short)
are optional. Missing colors become white. The packer discards alpha, textures,
UVs and PBR factors. It does not evaluate animation, skinning, morph targets,
sparse accessors or compressed geometry.

The packer bakes scene transforms into positions and normals and merges
primitives by full node name and layer. The mesh name is the fallback.
Unnamed geometry shares an empty node name. Give nodes distinct names to
keep their bounds separate.

## Decode in Blood

With the package available as `mesh_pack`, pass the raw file bytes to
`mesh_pack.decode(data: [u8]) -> ModelBundle fails { CcmpError }`.
Decompress HTTP or file compression first.

```blood
let bundle = mesh_pack.decode(bytes)?
if bundle.find("unit") is .Some(model) {
    for i in 0..model.parts.len() {
        let part = model.parts[i]
        assert part.indices.len() % 3 == 0
    }
}
```

- `ModelBundle` exposes `version`, `models`, `total_vertices()` and `total_indices()`.
  `find(key)` returns a borrowed model or `.None`.
- `Model` holds its key, bounds, named nodes, optional points in `markers`
  (empty by default), parts and a derived `has_clear` flag. Each node pivot
  is the center of its axis-aligned bounds.
- `ModelPart` exposes its node, layer, tint flag, bounds, vertices and local
  u32 indices. A 20-byte C-layout `PackedVertex` contains three f32 positions,
  three signed normal bytes, a zero pad byte, sRGB bytes and `finish_tag`.
  Keep the ordered finish list in your application to interpret the tag.
- Errors are `BadMagic`, `Truncated`, `BadMeta`, `BadLayer` and `OutOfBounds`.

## CCMP layout

All multibyte values are little-endian. Four ASCII bytes `CCMP` precede a u32
UTF-8 JSON byte count, the JSON itself, then zero padding to a four-byte
boundary. Offsets are relative to the binary payload that follows.

The root has `v` and `models`. The packer also writes `finishes` for tooling.
Each model has `key`, `min`, `max`, optional `markers`, a `nodes` object mapping
names to `[min,max]`, and `parts`. Bounds and points use XYZ triples.
Each part has `node`, `layer` (opaque, clear or emissive), `tinted` (any tinted
vertex), `min`, `max`, `vCount`, `iCount`, `idx32` and four byte offsets.

| Offset | Elements | Value before delta encoding |
| --- | --- | --- |
| `posOff` | vCount × 6 bytes | XYZ i16, reconstructed as midpoint + q × half-extent / 32767 |
| `normOff` | vCount × 3 bytes | XYZ i8 scaled by 127 |
| `colOff` | vCount × 4 bytes | RGB u8 and tag with finish index in bits 0–4 and tint in bit 5 |
| `idxOff` | iCount × 2 or 4 bytes | Triangle indices, u32 when idx32 is true, otherwise u16 |

The packer writes version 2. Each stream starts on a four-byte boundary.
Delta-code each component independently from zero with wrapping arithmetic
at its storage width. Zigzag signed deltas for positions, normals and indices
(0, −1, 1 map to 0, 1, 2). Keep color and tag deltas unsigned. Store one
byte plane at a time in component order, least significant byte first, so
all X low bytes precede all X high bytes. The decoder also accepts version 1
with direct interleaved components within each stream and no delta encoding.

## Verify

```sh
blood check && blood test && blood lint
node packer/test.mjs
```

The Node test creates a triangle GLB in a temporary directory, checks the
encoded streams and compressed copies, and compares the result with
`testdata/triangle.ccmp`. The Blood tests decode the same fixture.

MIT licensed.
