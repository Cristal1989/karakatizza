import sharp from "sharp";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 8_000_000;

function inputError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function median(values) {
  if (!values.length) return 255;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function estimateBackgroundColor(data, width, height, channels) {
  const rs = [];
  const gs = [];
  const bs = [];
  const stepX = Math.max(1, Math.floor(width / 120));
  const stepY = Math.max(1, Math.floor(height / 120));
  const bandX = Math.max(1, Math.min(width, Math.round(width * 0.04)));
  const bandY = Math.max(1, Math.min(height, Math.round(height * 0.04)));

  const add = (x, y) => {
    const offset = (y * width + x) * channels;
    const r = data[offset];
    const g = data[offset + 1];
    const b = data[offset + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);

    // Only learn the background from bright, nearly-neutral edge pixels.
    if (min >= 185 && max - min <= 48) {
      rs.push(r);
      gs.push(g);
      bs.push(b);
    }
  };

  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < bandX; x += stepX) add(x, y);
    for (let x = Math.max(0, width - bandX); x < width; x += stepX) add(x, y);
  }

  for (let x = 0; x < width; x += stepX) {
    for (let y = 0; y < bandY; y += stepY) add(x, y);
    for (let y = Math.max(0, height - bandY); y < height; y += stepY) add(x, y);
  }

  if (rs.length < 8) {
    return { r: 255, g: 255, b: 255 };
  }

  return {
    r: median(rs),
    g: median(gs),
    b: median(bs),
  };
}

function isBackgroundPixel(data, pixelIndex, channels, bg) {
  const offset = pixelIndex * channels;
  const r = data[offset];
  const g = data[offset + 1];
  const b = data[offset + 2];

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const brightness = (r + g + b) / 3;
  const distance = Math.sqrt(
    (r - bg.r) ** 2 +
    (g - bg.g) ** 2 +
    (b - bg.b) ** 2,
  );

  // The mask intentionally targets only a bright neutral studio background.
  // White rice/cream-cheese inside the roll is protected because flood-fill
  // starts at the outer border and cannot cross the salmon/product boundary.
  return (
    (brightness >= 225 && chroma <= 42 && distance <= 92) ||
    (brightness >= 242 && chroma <= 62)
  );
}

function enqueueIfBackground({
  pixelIndex,
  data,
  channels,
  bg,
  visited,
  queue,
  tail,
}) {
  if (visited[pixelIndex]) return tail;
  if (!isBackgroundPixel(data, pixelIndex, channels, bg)) return tail;

  visited[pixelIndex] = 1;
  queue[tail] = pixelIndex;
  return tail + 1;
}

export async function createSmmProductMask(imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) {
    throw inputError("Product image is required");
  }

  if (imageBuffer.length > MAX_IMAGE_BYTES) {
    throw inputError("Product image is too large", 413);
  }

  let decoded;

  try {
    decoded = await sharp(imageBuffer, { failOn: "error" })
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw inputError("Product image is invalid");
  }

  const { data, info } = decoded;
  const { width, height, channels } = info;

  if (!width || !height || channels < 3) {
    throw inputError("Product image is invalid");
  }

  const pixels = width * height;
  if (pixels > MAX_PIXELS) {
    throw inputError("Product image dimensions are too large", 413);
  }

  const bg = estimateBackgroundColor(data, width, height, channels);
  const visited = new Uint8Array(pixels);
  const queue = new Int32Array(pixels);
  let head = 0;
  let tail = 0;

  // Seed only background-like pixels connected to the outer border.
  for (let x = 0; x < width; x += 1) {
    tail = enqueueIfBackground({
      pixelIndex: x,
      data,
      channels,
      bg,
      visited,
      queue,
      tail,
    });
    tail = enqueueIfBackground({
      pixelIndex: (height - 1) * width + x,
      data,
      channels,
      bg,
      visited,
      queue,
      tail,
    });
  }

  for (let y = 1; y < height - 1; y += 1) {
    tail = enqueueIfBackground({
      pixelIndex: y * width,
      data,
      channels,
      bg,
      visited,
      queue,
      tail,
    });
    tail = enqueueIfBackground({
      pixelIndex: y * width + width - 1,
      data,
      channels,
      bg,
      visited,
      queue,
      tail,
    });
  }

  while (head < tail) {
    const index = queue[head++];
    const x = index % width;
    const y = Math.floor(index / width);

    if (x > 0) {
      tail = enqueueIfBackground({
        pixelIndex: index - 1,
        data,
        channels,
        bg,
        visited,
        queue,
        tail,
      });
    }
    if (x + 1 < width) {
      tail = enqueueIfBackground({
        pixelIndex: index + 1,
        data,
        channels,
        bg,
        visited,
        queue,
        tail,
      });
    }
    if (y > 0) {
      tail = enqueueIfBackground({
        pixelIndex: index - width,
        data,
        channels,
        bg,
        visited,
        queue,
        tail,
      });
    }
    if (y + 1 < height) {
      tail = enqueueIfBackground({
        pixelIndex: index + width,
        data,
        channels,
        bg,
        visited,
        queue,
        tail,
      });
    }
  }

  if (tail < Math.max(100, Math.round(pixels * 0.01))) {
    throw inputError(
      "Could not detect a removable white background around the product",
      422,
    );
  }

  const rgba = Buffer.allocUnsafe(pixels * 4);

  for (let i = 0; i < pixels; i += 1) {
    const offset = i * 4;
    rgba[offset] = 255;
    rgba[offset + 1] = 255;
    rgba[offset + 2] = 255;
    // Transparent = editable by the image model. Opaque = protect product.
    rgba[offset + 3] = visited[i] ? 0 : 255;
  }

  const mask = await sharp(rgba, {
    raw: {
      width,
      height,
      channels: 4,
    },
  })
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();

  return {
    buffer: mask,
    width,
    height,
    backgroundPixels: tail,
  };
}
