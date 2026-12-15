import { PhotonImage } from '@cf-wasm/photon';
import { receiptHints } from './receipt-hints.js';

// Inspect dimensions before allocating uncompressed RGBA pixels in the Worker.
function dimensions(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] === 137) return [view.getUint32(16), view.getUint32(20)];
  for (let pos = 2; pos + 9 < bytes.length && bytes[pos] === 255;) {
    const marker = bytes[pos + 1];
    if (marker === 255) { pos++; continue; }
    if ([192, 193, 194].includes(marker)) return [view.getUint16(pos + 7), view.getUint16(pos + 5)];
    if (marker === 218) break;
    const size = view.getUint16(pos + 2);
    if (size < 2) break;
    pos += size + 2;
  }
  return [0, 0];
}

// A screenshot taken mid-scroll carries the phone's scroll indicator: a thin
// grey bar near the right edge. Counted as ink, it joined every line beside
// it into one block, so no layout was found and every such screenshot went to
// review without a photo (15 Dec 2026). Columns near either edge with an
// unbroken dark run taller than any line of text are left out of the scan.
// Text at the edge is kept: no glyph is that tall.
function scrollBars(pixels, width, height, threshold) {
  const ignored = new Uint8Array(width);
  const band = Math.ceil(width * 0.06);
  const tallest = Math.max(24, Math.ceil(height * 0.025));
  for (let x = 0; x < width; x++) {
    if (x === band) x = Math.max(band, width - band);
    let run = 0;
    for (let y = 0, p = 4 * x; y < height; y++, p += 4 * width) {
      run = pixels[p + 3] === 255 && pixels[p + 1] < threshold ? run + 1 : 0;
      if (run > tallest) {
        ignored[x] = 1;
        break;
      }
    }
  }
  return ignored;
}

// Estimate paper white on a sparse grid. For a dim image, the usual
// cutoff can turn grey separators or the page border into rows of text.
function dimming(pixels, width, height) {
  const samples = [];
  for (let y = 1; y < 20; y++) for (let x = 1; x < 20; x++) {
    const i = Math.floor(y * height / 20) * width + Math.floor(x * width / 20);
    samples.push(pixels[i * 4 + 1]);
  }
  const white = samples.sort((a, b) => a - b)[Math.floor(samples.length * 0.9)];
  return white < 245 ? Math.min(48, 255 - white) : 0;
}

// ActiveSG's What, Where and When have aligned labels. Address lines
// start in the value column, as does the court line directly below When.
// Include only the first Who line. Locate the payment block separately.
function bounds(pixels, width, height, threshold = 166, retry = false) {
  const rows = [];
  const ignored = scrollBars(pixels, width, height, threshold);
  // JPEG can leave a broken one-pixel fringe next to a continuous scroll
  // bar. Only ignore it on a booking-only retry. Never widen a proof crop
  // or enable a payment check from this less certain layout.
  if (retry) {
    const bars = ignored.slice();
    for (let x = 0; x < width; x++) {
      if (bars[x]) ignored.fill(1, Math.max(0, x - 1), x + 2);
    }
  }
  for (let y = 0; y < height; y++) {
    let first = width, last = 0, count = 0;
    for (let x = 0, p = 4 * y * width; x < width; x++, p += 4) {
      // JPEG discards alpha. Never expose RGB hidden under PNG redactions.
      if (pixels[p + 3] !== 255) {
        pixels.fill(255, p, p + 4);
        continue;
      }
      if (pixels[p + 1] >= threshold || ignored[x]) continue;
      first = Math.min(first, x);
      last = x;
      count++;
    }
    if (count < Math.max(4, width / 300)) continue;
    const prev = rows.at(-1);
    if (!prev || y > prev.end + 2) rows.push({ start: y, end: y, left: first, right: last });
    else {
      prev.end = y;
      prev.left = Math.min(prev.left, first);
      prev.right = Math.max(prev.right, last);
    }
  }
  // At desktop scale a line's descenders ("g", "q") can come through as a
  // sliver of their own a few pixels below it, which broke the sequence of
  // lines and lost the layout. A sliver at most two pixels tall that close to
  // the line above it joins that line.
  for (let i = rows.length - 1; i > 0; i--) {
    const row = rows[i], prev = rows[i - 1];
    if (row.end - row.start > 2 || row.start - prev.end > 5) continue;
    prev.end = row.end;
    prev.left = Math.min(prev.left, row.left);
    prev.right = Math.max(prev.right, row.right);
    rows.splice(i, 1);
  }
  const hits = [];
  for (let i = 0; i + 4 < rows.length; i++) {
    const what = rows[i], where = rows[i + 1];
    const unit = (where.start - what.start) / 40;
    if (unit < 0.45 || unit > 5 || Math.abs(where.left - what.left) > 5 * unit
      || (what.end - what.start) / unit < 8 || (what.end - what.start) / unit > 19
      || Math.abs((what.right - what.left) / unit - 125) > 30) continue;
    const value = row => Math.abs((row.left - what.left) / unit - 65) < 8;
    let j = i + 2;
    while (j < rows.length && value(rows[j]) && j < i + 8) j++;
    if (j === i + 2 || j + 1 >= rows.length) continue;
    const when = rows[j], court = rows[j + 1];
    if (Math.abs(when.left - what.left) > 5 * unit || !value(court)
      || Math.abs((court.start - when.start) / unit - 28) > 6
      || Math.abs((court.right - court.left) / unit - 125) > 30
      || (when.right - when.left) / unit < 185
      || (court.end - court.start) / unit > 20) continue;
    if (rows.slice(i + 1, j + 1).some((row, n) =>
      row.end - row.start > 25 * unit || row.start - rows[i + n].start > 55 * unit)) continue;
    const heading = rows[i - 1];
    const top = heading && Math.abs((what.start - heading.start) / unit - 40) < 7
      && heading.end - heading.start < 24 * unit
      && Math.abs(heading.left - what.left) < 6 * unit
      && Math.abs((heading.right - heading.left) / unit - 163) < 32 ? heading.start : what.start;
    const who = rows[j + 2];
    const aligned = row => Math.abs(row.left - what.left) < 7 * unit;
    const hasName = who && aligned(who) && Math.abs((who.start - court.start) / unit - 40) < 7
      && who.right - who.left > 80 * unit && who.end - who.start < 21 * unit;
    const last = hasName ? j + 2 : j + 1;
    const pad = Math.ceil(10 * unit);
    const sections = [[Math.max(0, top - pad),
      Math.min(height, rows[last].end + pad, rows[last + 1]?.start ?? height)]];
    let right = Math.max(...rows.slice(i, last + 1).map(r => r.right));
    let payment = null;
    // Payment heading, line item, subtotal, GST, total, receipt ID, date,
    // issuer. Match the right-aligned amounts as well as the left heading.
    // Never span the private lines between the name and the receipt.
    for (let k = last + 1; !retry && k + 7 < rows.length; k++) {
      const [title, item, net, tax, total, ref, date, issuer] = rows.slice(k, k + 8);
      if (title.start - rows[last].end > 360 * unit) break;
      if (rows.slice(k, k + 8).some(row => row.end - row.start > 25 * unit)) continue;
      if (!aligned(title) || !aligned(item) || !aligned(issuer)
        || Math.abs((title.right - title.left) / unit - 167) > 30
        || Math.abs((item.start - title.start) / unit - 40) > 7
        || Math.abs((total.start - net.start) / unit - 64) > 8
        || Math.abs((issuer.end - title.start) / unit - 228) > 14
        || ![net, tax, total, ref, date, issuer].every(r => Math.abs(r.right - item.right) < 8 * unit)
        || [net, tax, total, ref, date].some(r => r.right - r.left > 230 * unit)) continue;
      sections.push([Math.max(title.start - pad, rows[k - 1].end + 1),
        Math.min(height, issuer.end + pad, rows[k + 8]?.start ?? height)]);
      payment = [sections[1][0], Math.min(net.start, item.end + pad)];
      right = Math.max(right, item.right);
      break;
    }
    hits.push({ left: Math.max(0, what.left - pad), right: Math.min(width, right + pad), sections, pad, hasName: Boolean(hasName),
      unit, what, where, when, court, above: rows.slice(Math.max(0, i - 8), i),
      slot: [Math.max(what.end + 1, where.start - pad), Math.min(rows[j + 2]?.start ?? height, court.end + pad)],
      slotRight: Math.min(width, Math.max(where.right, when.right, court.right) + pad), payment });
  }
  // Resizing and blur can wash out the grey address and court. Retry only a
  // missing layout. Never turn two candidates into a single booking. On this
  // pass keep just the booking, so it cannot enable automatic import.
  if (!hits.length) {
    if (!retry) {
      const dim = dimming(pixels, width, height);
      if (dim || ignored.includes(1)) return bounds(pixels, width, height, threshold - dim, true);
    }
    const next = [190, 216, 232].find(level => level > threshold);
    if (next) return bounds(pixels, width, height, next, true);
  }
  return hits.length === 1 ? hits[0] : null;
}

// Two disjoint inputs. The payment reader cannot copy the booking line or
// the payment timestamp, and the court reader never sees the payment section.
function strip(pixels, width, left, right, [top, bottom]) {
  const stride = (right - left) * 4;
  const data = new Uint8Array(stride * (bottom - top));
  for (let y = top; y < bottom; y++) {
    data.set(pixels.subarray((y * width + left) * 4, (y * width + right) * 4), (y - top) * stride);
  }
  const crop = new PhotonImage(data, right - left, bottom - top);
  try { return crop.get_bytes_jpeg(95); } finally { crop.free(); }
}

export function cropReceipt(bytes, details = {}, readLayout = null) {
  let source, clipped;
  try {
    const [width, height] = dimensions(bytes);
    if (!width || !height || width * height > 4000000) return null;
    source = PhotonImage.new_from_byteslice(bytes);
    if (source.get_width() !== width || source.get_height() !== height) return null;
    const pixels = source.get_raw_pixels();
    source.free();
    source = null;
    const box = bounds(pixels, width, height);
    if (!box) return null;
    const { left, right, sections, pad } = box;
    const w = right - left;
    const h = sections.reduce((sum, [start, end]) => sum + end - start, 0) + pad * (sections.length - 1);
    const out = new Uint8Array(w * h * 4).fill(255);
    let offset = 0;
    for (const [start, end] of sections) {
      for (let y = start; y < end; y++) {
        out.set(pixels.subarray((y * width + left) * 4, (y * width + right) * 4), offset);
        offset += w * 4;
      }
      offset += pad * w * 4;
    }
    clipped = new PhotonImage(out, w, h);
    const jpeg = clipped.get_bytes_jpeg(90);
    if (jpeg.length > 800000) return null;
    if (box.payment) {
      details.slot = strip(pixels, width, left, box.slotRight, box.slot);
      details.payment = strip(pixels, width, left, right, box.payment);
    }
    details.hasName = box.hasName;
    details.hasPayment = sections.length === 2;
    details.hints = receiptHints(pixels, width, height, box);
    if (readLayout) details.local = readLayout(pixels, width, height, box, details.hints);
    return jpeg;
  } catch {
    return null;
  } finally {
    clipped?.free();
    source?.free();
  }
}
