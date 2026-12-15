// A second look at two tiny regions on a known ActiveSG layout. This never
// certifies a booking. It can supply a missing field for private review or
// warn about a contradictory reading. Unsupported fonts and formats abstain.
// Hand-drawn 6 x 10 stroke masks, one six-bit row per number, left bit first.
const masks = [
  [30,51,33,33,33,33,33,33,51,30], // 0
  [ 3, 7,27,35, 3, 3, 3, 3, 3, 3],
  [30,35, 1, 1, 2, 4, 8,16,32,63],
  [30,35, 1, 2,14, 3, 1, 1,35,30],
  [ 2, 6, 6,10,18,18,34,63, 2, 2],
  [31,16,16,16,30, 3, 1, 1,35,30],
  [14,24,16,32,62,51,33,33,51,30],
  [63, 1, 2, 2, 4, 4, 8, 8,16,16],
  [30,51,33,18,30,51,33,33,51,30],
  [30,51,33,33,51,31, 1, 2, 6,28],
  [46,51,33,33,33,51,46,32,32,32], // p
  [30,51, 1, 1,15,57,33,33,51,29], // a
].map(rows => rows.flatMap(row => Array.from({ length: 6 }, (_, i) => (row >> (5 - i)) & 1)));

export function words(row, scale, pixel, contrast) {
  const top = row.start - Math.round(3 * scale);
  const bottom = row.end + Math.round(3 * scale);
  const threshold = pixel(row.left, top) - contrast;
  const groups = [];
  for (let x = row.left; x <= row.right + Math.ceil(3 * scale); x++) {
    for (let y = top; y <= bottom; y++) {
      if (pixel(x, y) >= threshold) continue;
      let g = groups.at(-1);
      if (!g || x - g.right > 3.5 * scale + 1) {
        g = { left: x, right: x, top: y, bottom: y };
        groups.push(g);
      }
      g.right = x;
      g.top = Math.min(g.top, y);
      g.bottom = Math.max(g.bottom, y);
    }
  }
  return groups;
}

const width = g => g.right + 1 - g.left;

// Normalized correlation is independent of brightness. Sample at neighbouring
// half-pixel offsets since a Telegram thumbnail may have only 7-pixel digits.
function scores(group, pixel, start, end) {
  const left = group.left + width(group) * start;
  const xStep = width(group) * (end - start) / 6;
  const yStep = (group.bottom + 1 - group.top) / 10;
  const best = masks.map(() => 0);
  for (const dx of [-0.5, 0, 0.5]) for (const dy of [-0.5, 0, 0.5]) {
    const samples = [];
    let sum = 0, squares = 0;
    for (let y = 0; y < 10; y++) for (let x = 0; x < 6; x++) {
      const px = left + dx + (x + 0.5) * xStep - 0.5;
      const py = group.top + dy + (y + 0.5) * yStep - 0.5;
      const i = Math.floor(px), j = Math.floor(py), a = px - i, b = py - j;
      const ink = 255 - ((pixel(i, j) * (1 - a) + pixel(i + 1, j) * a) * (1 - b)
        + (pixel(i, j + 1) * (1 - a) + pixel(i + 1, j + 1) * a) * b);
      samples.push(ink);
      sum += ink;
      squares += ink * ink;
    }
    const variance = squares - sum * sum / 60;
    if (variance < 60 * 12 ** 2) continue;
    for (let n = 0; n < masks.length; n++) {
      let count = 0, overlap = 0;
      for (let k = 0; k < 60; k++) {
        if (masks[n][k]) { count++; overlap += samples[k]; }
      }
      const score = (overlap - sum * count / 60) / Math.sqrt(variance * (count - count * count / 60));
      best[n] = Math.max(best[n], score);
    }
  }
  return best;
}

function digit(values, minimum, margin) {
  const numbers = values.slice(0, 10);
  const best = Math.max(...numbers);
  const index = numbers.indexOf(best);
  numbers[index] = 0;
  return best >= minimum && best - Math.max(...numbers) >= margin ? index : null;
}

// Only two digits with a leading zero. A one has a narrower ink bounding box.
function courtNumber(row, scale, pixel) {
  const parts = words(row, scale, pixel, 50);
  const g = parts.at(-1);
  if (parts.length < 3 || width(g) < 11 * scale || width(g) > 21 * scale
      || g.bottom - g.top < 5 || g.bottom - g.top > 15 * scale) return null;
  const zero = scores(g, pixel, 0, 0.45)[0];
  const normal = scores(g, pixel, 0.57, 1);
  const narrowZero = scores(g, pixel, 0, 0.51)[0];
  normal[1] = scores(g, pixel, 0.64, 1)[1];
  const leading = i => i === 1 ? narrowZero : zero;
  const result = digit(normal.map((score, i) => (leading(i) + score) / 2), 0.70, 0.08);
  if (!result || result > 5 || leading(result) < 0.60 || normal[result] < 0.60) return null;
  return String(result);
}

// Accept only the compact single-hour format "h:00 pm" or "h:00 am".
// A preceding dash or detached digit could turn an end time or 12 into 2.
function hourOnTheHour(row, scale, pixel) {
  const parts = words(row, scale, pixel, 36);
  const before = parts.at(-3), clock = parts.at(-2), suffix = parts.at(-1);
  if (!before || width(before) < 20 * scale || width(clock) < 27 * scale || width(clock) > 33 * scale
      || width(suffix) < 19 * scale || width(suffix) > 26 * scale || clock.bottom - clock.top < 9
      || row.right - row.left > 260 * scale) return null;
  const hour = digit(scores(clock, pixel, 0, 0.26), 0.66, 0.12);
  if (!hour || digit(scores(clock, pixel, 0.44, 0.69), 0.65, 0.10) !== 0
      || digit(scores(clock, pixel, 0.74, 1), 0.65, 0.10) !== 0) return null;
  const letters = scores(suffix, pixel, 0, 0.39);
  const descent = (suffix.bottom - clock.bottom) / scale;
  if (descent >= 2 && descent < 6 && letters[10] >= 0.65) return hour + 12;
  if (Math.abs(descent) <= 1 && hour >= 7 && letters[11] >= 0.65) return hour;
  return null;
}

// A translucent phone status bar can obscure a large heading (including
// Payment pending) but leave rows of faint lettering behind the clock.
// This is a reason to ask for a clearer image, never evidence of payment.
function obscuredHeading(width, scale, pixel) {
  const margin = Math.floor(Math.max(width * 0.22, width / 2 - 100 * scale));
  const span = width - 2 * margin;
  if (span < 1) return false;
  const background = Array.from({ length: 19 }, (_, i) => pixel(margin + Math.floor(span * i / 19), 0))
    .sort((a, b) => a - b)[9];
  let run = 0;
  for (let y = 0; y < 48 * scale; y++) {
    let dark = 0, faint = 0;
    for (let x = margin; x < width - margin; x++) {
      const value = pixel(x, y);
      if (value < background - 33) dark++;
      else if (value < background - 10) faint++;
    }
    // Downsizing can spread faint strokes over two thirds of a scanline.
    if (dark < span * 0.01 && faint > span * 0.15 && faint < span * 0.75) run++;
    else run = 0;
    if (run >= 9 * scale) return true;
  }
  return false;
}

export function receiptHints(pixels, width, height, { unit, when, court }) {
  const pixel = (x, y) => x < 0 || x >= width || y < 0 || y >= height ? 255 : pixels[4 * (y * width + x) + 1];
  return {
    court: courtNumber(court, unit, pixel),
    hour: hourOnTheHour(when, unit, pixel),
    obscured: obscuredHeading(width, unit, pixel),
  };
}
