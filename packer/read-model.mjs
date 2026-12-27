import { readFile } from "node:fs/promises";

function parseFinish(material, finishes) {
  const name = material?.name || finishes[0];
  const tinted = name.endsWith("Tint");
  const finish = tinted ? name.slice(0, -4) : name;
  const id = finishes.indexOf(finish);
  if (id < 0) throw new Error("Unknown material " + name);
  const clear = finish === "Glass" || material?.alphaMode === "BLEND";
  return { id, tinted, layer: clear ? "clear" : finish === "Emissive" ? "emissive" : "opaque" };
}

function linearToSrgbByte(x) {
  const c = Math.max(0, Math.min(1, x));
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

// Column-major 4x4 matrix helpers matching glTF
function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4Mul(a, b) {
  const out = Array.from({ length: 16 });
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[row] * b[col * 4 + 0] +
        a[1 * 4 + row] * b[col * 4 + 1] +
        a[2 * 4 + row] * b[col * 4 + 2] +
        a[3 * 4 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

function mat4FromTRS(t = [0, 0, 0], q = [0, 0, 0, 1], s = [1, 1, 1]) {
  const [x, y, z, w] = q;
  const x2 = x + x,
    y2 = y + y,
    z2 = z + z;
  const xx = x * x2,
    xy = x * y2,
    xz = x * z2;
  const yy = y * y2,
    yz = y * z2,
    zz = z * z2;
  const wx = w * x2,
    wy = w * y2,
    wz = w * z2;
  const [sx, sy, sz] = s;
  return [
    (1 - (yy + zz)) * sx,
    (xy + wz) * sx,
    (xz - wy) * sx,
    0,
    (xy - wz) * sy,
    (1 - (xx + zz)) * sy,
    (yz + wx) * sy,
    0,
    (xz + wy) * sz,
    (yz - wx) * sz,
    (1 - (xx + yy)) * sz,
    0,
    t[0],
    t[1],
    t[2],
    1,
  ];
}

function nodeMatrix(node) {
  if (node.matrix) return node.matrix;
  return mat4FromTRS(node.translation, node.rotation, node.scale);
}

function readAccessor(gltf, bin, index, types, components) {
  const a = gltf.accessors[index];
  const view = gltf.bufferViews[a?.bufferView];
  if (
    !view ||
    view.buffer !== 0 ||
    a.sparse ||
    !types.includes(a.type) ||
    !components.includes(a.componentType)
  )
    throw new Error("Unsupported accessor " + index);
  const ArrayType = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[
    a.componentType
  ];
  const numComps = { SCALAR: 1, VEC3: 3, VEC4: 4 }[a.type];
  const width = numComps * ArrayType.BYTES_PER_ELEMENT;
  const stride = view.byteStride ?? width;
  const start = view.byteOffset ?? 0;
  const offset = a.byteOffset ?? 0;
  const { count, componentType } = a;
  if (
    ![start, offset, stride, count, view.byteLength].every(Number.isSafeInteger) ||
    start < 0 ||
    offset < 0 ||
    count < 1 ||
    stride < width ||
    start + view.byteLength > bin.length ||
    offset + (count - 1) * stride + width > view.byteLength
  ) {
    throw new Error("Invalid range for accessor " + index);
  }
  const base = bin.byteOffset + start + offset;
  const data =
    stride === width
      ? new ArrayType(bin.buffer, base, count * numComps)
      : new ArrayType(count * numComps);
  if (stride !== width) {
    for (let i = 0; i < count; i++)
      data.set(new ArrayType(bin.buffer, base + i * stride, numComps), i * numComps);
  }
  if (!data.every(Number.isFinite)) throw new Error("Non-finite accessor " + index);
  return { data, count, numComps, componentType };
}

export async function parseGlb(path, key, finishes, markers) {
  const buf = await readFile(path);
  if (
    buf.length < 28 ||
    buf.toString("latin1", 0, 4) !== "glTF" ||
    buf.readUInt32LE(4) !== 2 ||
    buf.readUInt32LE(8) !== buf.length ||
    buf.toString("latin1", 16, 20) !== "JSON"
  )
    throw new Error("Invalid GLB header");
  const jsonEnd = 20 + buf.readUInt32LE(12);
  const gltf = JSON.parse(buf.toString("utf8", 20, jsonEnd));
  const bin = buf.subarray(jsonEnd + 8);
  if (
    gltf.asset.version !== "2.0" ||
    buf.readUInt32LE(jsonEnd) !== bin.length ||
    buf.readUInt32LE(jsonEnd + 4) !== 0x004e4942 ||
    gltf.buffers.length !== 1 ||
    gltf.buffers[0].uri !== undefined ||
    gltf.buffers[0].byteLength > bin.length
  )
    throw new Error("Expected a GLB 2.0 file with one embedded buffer");
  // Compute world matrix for every node in default scene
  const scene = gltf.scenes[gltf.scene ?? 0];
  const worldMats = new Map();
  const visit = (idx, parentMat) => {
    if (worldMats.has(idx)) throw new Error("Repeated scene node " + idx);
    const node = gltf.nodes[idx];
    const m = mat4Mul(parentMat, nodeMatrix(node));
    worldMats.set(idx, m);
    for (const c of node.children || []) visit(c, m);
  };
  for (const r of scene.nodes || []) visit(r, mat4Identity());

  // Extract raw primitives grouped by (nodeName, layer)
  const buckets = new Map();
  for (const [nodeIdx, m] of worldMats) {
    const node = gltf.nodes[nodeIdx];
    if (node.mesh === undefined) continue;
    const mesh = gltf.meshes[node.mesh];
    const nodeName = node.name ?? mesh.name ?? "";
    if (typeof nodeName !== "string") throw new Error("Invalid node name");

    const m0 = m[0],
      m1 = m[1],
      m2 = m[2];
    const m4 = m[4],
      m5 = m[5],
      m6 = m[6];
    const m8 = m[8],
      m9 = m[9],
      m10 = m[10];

    // Cofactor columns divided by the determinant give the inverse transpose.
    const a = m5 * m10 - m6 * m9,
      b = m6 * m8 - m4 * m10,
      c = m4 * m9 - m5 * m8;
    const d = m9 * m2 - m10 * m1,
      e = m10 * m0 - m8 * m2,
      f = m8 * m1 - m9 * m0;
    const g = m1 * m6 - m2 * m5,
      h = m2 * m4 - m0 * m6,
      j = m0 * m5 - m1 * m4;
    const det = m0 * a + m1 * b + m2 * c;
    if (!det || !Number.isFinite(det)) throw new Error("Invalid or singular node transform");

    for (const prim of mesh.primitives) {
      if ((prim.mode ?? 4) !== 4) throw new Error("Only triangles are supported");
      const material = gltf.materials?.[prim.material];
      if (prim.material !== undefined && !material) throw new Error("Invalid material index");
      const { id: finishId, tinted, layer } = parseFinish(material, finishes);
      const posA = readAccessor(gltf, bin, prim.attributes.POSITION, ["VEC3"], [5126]);
      const normA = readAccessor(gltf, bin, prim.attributes.NORMAL, ["VEC3"], [5126]);
      const colA =
        prim.attributes.COLOR_0 !== undefined
          ? readAccessor(gltf, bin, prim.attributes.COLOR_0, ["VEC3", "VEC4"], [5121, 5123, 5126])
          : null;
      const idxA =
        prim.indices !== undefined
          ? readAccessor(gltf, bin, prim.indices, ["SCALAR"], [5121, 5123, 5125])
          : null;
      const vCount = posA.count;
      if (
        normA.count !== vCount ||
        (colA && colA.count !== vCount) ||
        (idxA?.count ?? vCount) % 3 ||
        idxA?.data.some((i) => i >= vCount)
      )
        throw new Error("Inconsistent triangle data");
      const pos = new Float32Array(vCount * 3);
      const norm = new Float32Array(vCount * 3);
      const col = new Uint8Array(vCount * 4);
      const packedTag = (finishId & 31) | (tinted ? 32 : 0);

      const colScale =
        colA?.componentType === 5123 ? 1 / 65535 : colA?.componentType === 5121 ? 1 / 255 : 1;

      for (let i = 0; i < vCount; i++) {
        const px = posA.data[i * 3],
          py = posA.data[i * 3 + 1],
          pz = posA.data[i * 3 + 2];
        pos[i * 3] = m0 * px + m4 * py + m8 * pz + m[12];
        pos[i * 3 + 1] = m1 * px + m5 * py + m9 * pz + m[13];
        pos[i * 3 + 2] = m2 * px + m6 * py + m10 * pz + m[14];

        const nx = normA.data[i * 3],
          ny = normA.data[i * 3 + 1],
          nz = normA.data[i * 3 + 2];
        const tnx = (a * nx + d * ny + g * nz) / det;
        const tny = (b * nx + e * ny + h * nz) / det;
        const tnz = (c * nx + f * ny + j * nz) / det;
        const nl = Math.hypot(tnx, tny, tnz);
        if (!nl || !Number.isFinite(nl)) throw new Error("Invalid normal");
        norm[i * 3] = tnx / nl;
        norm[i * 3 + 1] = tny / nl;
        norm[i * 3 + 2] = tnz / nl;

        if (colA) {
          const nc = colA.numComps;
          col[i * 4] = linearToSrgbByte(colA.data[i * nc] * colScale);
          col[i * 4 + 1] = linearToSrgbByte(colA.data[i * nc + 1] * colScale);
          col[i * 4 + 2] = linearToSrgbByte(colA.data[i * nc + 2] * colScale);
        } else {
          col[i * 4] = 255;
          col[i * 4 + 1] = 255;
          col[i * 4 + 2] = 255;
        }
        col[i * 4 + 3] = packedTag;
      }

      if (!pos.every(Number.isFinite)) throw new Error("Invalid transformed position");
      const indices = idxA
        ? new Uint32Array(idxA.data)
        : Uint32Array.from({ length: vCount }, (_, i) => i);

      if (det < 0) {
        for (let k = 0; k < indices.length; k += 3) {
          [indices[k + 1], indices[k + 2]] = [indices[k + 2], indices[k + 1]];
        }
      }
      const bKey = `${nodeName}|${layer}`;
      let bucket = buckets.get(bKey);
      if (!bucket) {
        bucket = {
          node: nodeName,
          layer,
          tinted: false,
          posList: [],
          normList: [],
          colList: [],
          idxList: [],
          vTotal: 0,
          iTotal: 0,
        };
        buckets.set(bKey, bucket);
      }
      if (tinted) bucket.tinted = true;
      bucket.posList.push(pos);
      bucket.normList.push(norm);
      bucket.colList.push(col);
      bucket.idxList.push(indices);
      bucket.vTotal += vCount;
      bucket.iTotal += indices.length;
    }
  }

  // Merge each bucket into one indexed geometry
  const modelMin = [Infinity, Infinity, Infinity];
  const modelMax = [-Infinity, -Infinity, -Infinity];
  const nodeBoxes = Object.create(null);
  const parts = [];

  for (const b of buckets.values()) {
    const pos = new Float32Array(b.vTotal * 3);
    const norm = new Int8Array(b.vTotal * 3);
    const col = new Uint8Array(b.vTotal * 4);
    const useU32 = b.vTotal > 65535;
    const idx = useU32 ? new Uint32Array(b.iTotal) : new Uint16Array(b.iTotal);

    const pMin = [Infinity, Infinity, Infinity];
    const pMax = [-Infinity, -Infinity, -Infinity];

    let vOff = 0;
    let iOff = 0;
    for (let k = 0; k < b.posList.length; k++) {
      const pArr = b.posList[k];
      const nArr = b.normList[k];
      const cArr = b.colList[k];
      const ixArr = b.idxList[k];
      const vc = pArr.length / 3;

      pos.set(pArr, vOff * 3);
      col.set(cArr, vOff * 4);
      for (let i = 0; i < vc; i++) {
        for (let a = 0; a < 3; a++) {
          const val = pArr[i * 3 + a];
          if (val < pMin[a]) pMin[a] = val;
          if (val > pMax[a]) pMax[a] = val;
          norm[(vOff + i) * 3 + a] = Math.max(
            -127,
            Math.min(127, Math.round(nArr[i * 3 + a] * 127)),
          );
        }
      }
      for (let i = 0; i < ixArr.length; i++) idx[iOff + i] = ixArr[i] + vOff;
      vOff += vc;
      iOff += ixArr.length;
    }

    // Quantize positions into Int16 within [pMin, pMax]
    const qPos = new Int16Array(b.vTotal * 3);
    const span = [pMax[0] - pMin[0] || 1, pMax[1] - pMin[1] || 1, pMax[2] - pMin[2] || 1];
    for (let i = 0; i < b.vTotal; i++) {
      for (let a = 0; a < 3; a++) {
        const t = (pos[i * 3 + a] - pMin[a]) / span[a];
        qPos[i * 3 + a] = Math.max(-32767, Math.min(32767, Math.round((t * 2 - 1) * 32767)));
      }
    }

    for (let a = 0; a < 3; a++) {
      if (pMin[a] < modelMin[a]) modelMin[a] = pMin[a];
      if (pMax[a] > modelMax[a]) modelMax[a] = pMax[a];
    }
    if (b.node) {
      const nb = nodeBoxes[b.node] ?? [
        [Infinity, Infinity, Infinity],
        [-Infinity, -Infinity, -Infinity],
      ];
      for (let a = 0; a < 3; a++) {
        nb[0][a] = Math.min(nb[0][a], pMin[a]);
        nb[1][a] = Math.max(nb[1][a], pMax[a]);
      }
      nodeBoxes[b.node] = nb;
    }

    parts.push({
      node: b.node,
      layer: b.layer,
      tinted: b.tinted,
      vCount: b.vTotal,
      iCount: b.iTotal,
      idx32: useU32,
      min: pMin,
      max: pMax,
      qPos,
      norm,
      col,
      idx,
    });
  }
  if (!parts.length) throw new Error("Scene contains no triangles");
  return { key, markers, min: modelMin, max: modelMax, nodes: nodeBoxes, parts };
}
