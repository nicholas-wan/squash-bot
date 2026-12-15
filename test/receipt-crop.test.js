import { expect, it } from 'vitest';
import { PhotonImage } from '@cf-wasm/photon';
import { cropReceipt } from '../src/receipt-crop.js';
import { sampleImage } from './receipt-fixture.js';

it('does not expose transparent PNG pixels when converted to opaque JPEG', () => {
  const original = PhotonImage.new_from_byteslice(sampleImage(1, true));
  const pixels = original.get_raw_pixels();
  original.free();
  for (let y = 110; y < 135; y++) pixels.fill(0, (y * 370 + 190) * 4, (y * 370 + 250) * 4);
  const png = new PhotonImage(pixels, 370, 400);
  const jpeg = PhotonImage.new_from_byteslice(cropReceipt(png.get_bytes()));
  try {
    expect(jpeg.get_raw_pixels()[(70 * jpeg.get_width() + 200) * 4]).toBeGreaterThan(245);
  } finally { jpeg.free(); png.free(); }
});

it('refuses a tall unrelated image in place of an address row', () => {
  const original = PhotonImage.new_from_byteslice(sampleImage(1, true));
  const pixels = original.get_raw_pixels();
  original.free();
  for (let y = 168; y < 205; y++) pixels.fill(0, (y * 370 + 85) * 4, (y * 370 + 250) * 4);
  for (let p = 3; p < pixels.length; p += 4) pixels[p] = 255;
  const png = new PhotonImage(pixels, 370, 400);
  try { expect(cropReceipt(png.get_bytes())).toBeNull(); } finally { png.free(); }
});

it.each([true, false])('joins name and receipt without the two private rows (PNG %s)', png => {
  const image = PhotonImage.new_from_byteslice(cropReceipt(sampleImage(1, png, true)));
  try {
    const data = image.get_raw_pixels();
    const ink = (x, y) => data[(y * image.get_width() + x) * 4] < 128;
    expect(image.get_height()).toBe(532);
    expect(ink(100, 255)).toBe(true); // Who
    expect(ink(100, 285)).toBe(false); // gap
    expect(ink(100, 298)).toBe(true); // payment heading
    expect(ink(280, 438)).toBe(true); // total
    expect(ink(280, 475)).toBe(true); // reference
    expect(ink(280, 496)).toBe(true); // date
    expect(ink(100, 515)).toBe(true); // issuer
  } finally { image.free(); }
});

// Paints grey (115) into an RGBA copy of the payment fixture and crops it.
function cropWith(paint) {
  const original = PhotonImage.new_from_byteslice(sampleImage(1, true, true));
  const w = original.get_width(), h = original.get_height();
  const pixels = original.get_raw_pixels();
  original.free();
  paint((x, y) => pixels.fill(115, (y * w + x) * 4, (y * w + x) * 4 + 3));
  const png = new PhotonImage(pixels, w, h);
  try {
    const bytes = cropReceipt(png.get_bytes());
    if (!bytes) return null;
    const image = PhotonImage.new_from_byteslice(bytes);
    try { return image.get_height(); } finally { image.free(); }
  } finally { png.free(); }
}

// 15 Dec 2026: an iPhone scroll indicator down the right edge joined every
// row into one, so a real receipt was refused before it was ever read.
it('ignores a scroll indicator at the edge of the screenshot', () => {
  expect(cropWith(dot => {
    for (let y = 40; y < 700; y++) for (let x = 360; x < 364; x++) dot(x, y);
  })).toBe(532);
});

it('tolerates a broken fringe beside a scrollbar only in a booking-only crop', () => {
  const height = cropWith(dot => {
    for (let y = 40; y < 700; y++) {
      dot(360, y);
      if (y % 3) dot(359, y);
    }
  });
  expect(height).toBeGreaterThan(250);
  expect(height).toBeLessThan(300);
});

// At desktop scale a descender can leave a sliver row just under its line.
it('merges a descender sliver into the line above it', () => {
  expect(cropWith(dot => {
    for (let y = 248; y < 250; y++) for (let x = 40; x < 80; x++) dot(x, y);
  })).toBe(532);
});

it.each([202, 225])('recovers faint courts at %i without enabling automatic payment verification', value => {
  const source = PhotonImage.new_from_byteslice(sampleImage(1, true, true));
  const pixels = source.get_raw_pixels();
  source.free();
  for (let y = 260; y < 273; y++) {
    for (let x = 85; x < 210; x++) pixels.fill(value, (y * 370 + x) * 4, (y * 370 + x) * 4 + 3);
  }
  const image = new PhotonImage(pixels, 370, 730);
  const details = {};
  try {
    expect(cropReceipt(image.get_bytes(), details)).not.toBeNull();
    expect(details).toMatchObject({ hasPayment: false, hints: { court: null, hour: null } });
    expect(details.payment).toBeUndefined();
    expect(details.slot).toBeUndefined();
  } finally { image.free(); }
});

it('cannot use the fainter threshold to pick one of two booking cards', () => {
  const source = PhotonImage.new_from_byteslice(sampleImage(1, true));
  const pixels = source.get_raw_pixels();
  source.free();
  const twoCards = new Uint8Array(pixels.length * 2);
  twoCards.set(pixels);
  twoCards.set(pixels, pixels.length);
  const image = new PhotonImage(twoCards, 370, 800);
  const details = {};
  try {
    expect(cropReceipt(image.get_bytes(), details)).toBeNull();
    expect(details).toEqual({});
  } finally { image.free(); }
});

it.each([false, true])('keeps the name and crops before the private line (PNG %s)', png => {
  const image = PhotonImage.new_from_byteslice(cropReceipt(sampleImage(2, png)));
  try {
    expect(image.get_height()).toBeGreaterThan(520);
    expect(image.get_height()).toBeLessThan(560);
    expect(image.get_width()).toBeLessThan(740);
  } finally { image.free(); }
});

// The cap is what keeps a small file that decodes to a huge canvas from
// exhausting the Worker's memory. The same card on a canvas just under and just
// over four megapixels shows the cap, not the layout, decides.
it('decodes nothing over four megapixels, however well the card reads', () => {
  const source = PhotonImage.new_from_byteslice(sampleImage(1, true, true));
  const card = source.get_raw_pixels();
  source.free();
  const encode = (height) => {
    const pixels = new Uint8Array(370 * height * 4).fill(255);
    pixels.set(card);
    const image = new PhotonImage(pixels, 370, height);
    try { return image.get_bytes_jpeg(95); } finally { image.free(); }
  };
  expect(cropReceipt(encode(10800))).not.toBeNull(); // 3,996,000 pixels
  expect(cropReceipt(encode(10820))).toBeNull(); // 4,003,400 pixels
});
