import assert from "node:assert/strict";
import { test } from "node:test";
import jsQR from "jsqr";
import { qrMatrix, qrSvg } from "../dist/qr.js";

function decode(matrix) {
  const scale = 4;
  const size = (matrix.length + 8) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (matrix[Math.floor(y / scale) - 4]?.[Math.floor(x / scale) - 4]) {
        data.fill(0, (y * size + x) * 4, (y * size + x) * 4 + 3);
      }
    }
  }
  return jsQR(data, size, size)?.data;
}

test("every supported length decodes back to the original text", () => {
  const versions = new Set();
  for (let n = 1; n <= 180; n++) {
    const text = Array.from({ length: n }, (_, i) => String.fromCharCode(33 + ((i * 7 + n) % 90))).join("");
    const matrix = qrMatrix(text);
    versions.add((matrix.length - 17) / 4);
    assert.equal(decode(matrix), text, `length ${n}`);
  }
  assert.deepEqual([...versions], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test("rejects text that does not fit, and SVG never contains the raw text", () => {
  assert.throws(() => qrMatrix("x".repeat(181)), RangeError);
  assert.ok(!qrSvg("<script>").includes("script"));
});
