import { PhotonImage } from '@cf-wasm/photon';

// Synthetic layout including a private line below the court. No user images
// belong in the test suite.
export function sampleImage(scale = 1, png = false, payment = false) {
  const w = 370 * scale, h = (payment ? 730 : 400) * scale;
  const pixels = new Uint8Array(w * h * 4).fill(255);
  for (const [x, y, len] of [[20, 60, 163],[20, 100, 125],[20, 140, 250],[85, 168, 245],
    [85, 192, 230],[20, 232, 250],[85, 260, 125],[20, 300, 290],[85, 332, 135],[85, 364, 135],
    ...(payment ? [[20, 440, 167],[20, 479, 330],[155, 516, 195],[250, 548, 100],
      [244, 580, 106],[188, 618, 162],[200, 638, 150],[20, 658, 330]] : [])]) {
    for (let row = y * scale; row < (y + 13) * scale; row++) {
      for (let col = x * scale; col < (x + len) * scale; col++) {
        pixels.fill(35, (row * w + col) * 4, (row * w + col) * 4 + 3);
      }
    }
  }
  const image = new PhotonImage(pixels, w, h);
  try { return png ? image.get_bytes() : image.get_bytes_jpeg(95); } finally { image.free(); }
}
