import sharp from "sharp";
import fetch from "node-fetch";

const STORY_WIDTH = 1080;
const STORY_HEIGHT = 1920;
const PRODUCT_BOX_WIDTH = 900;
const PRODUCT_BOX_HEIGHT = 700;
const PRODUCT_IMAGE_MAX_BYTES = 12 * 1024 * 1024;
const PRODUCT_IMAGE_TIMEOUT_MS = 10000;

function renderInputError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function cleanText(value, maxLength = 700) {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\uFE0F/gu, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function wrapText(value, maxChars, maxLines) {
  const text = cleanText(value);
  if (!text) return [];

  const words = text.split(" ");
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;

    if (candidate.length <= maxChars || !current) {
      current = candidate;
      continue;
    }

    lines.push(current);
    current = word;

    if (lines.length === maxLines) break;
  }

  if (lines.length < maxLines && current) {
    lines.push(current);
  }

  const consumedWords = lines.join(" ").split(" ").filter(Boolean).length;
  if (consumedWords < words.length && lines.length) {
    const lastIndex = lines.length - 1;
    const base = lines[lastIndex].replace(/[.…]+$/u, "");
    lines[lastIndex] = `${base.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }

  return lines.slice(0, maxLines);
}

function svgTextLines({
  lines,
  x,
  y,
  fontSize,
  lineHeight,
  fill = "#FFFFFF",
  weight = 500,
  anchor = "start",
  opacity = 1,
}) {
  return lines
    .map(
      (line, index) =>
        `<text x="${x}" y="${y + index * lineHeight}" ` +
        `font-family="DejaVu Sans, Arial, sans-serif" ` +
        `font-size="${fontSize}" font-weight="${weight}" ` +
        `fill="${fill}" fill-opacity="${opacity}" text-anchor="${anchor}">` +
        `${escapeXml(line)}</text>`,
    )
    .join("\n");
}

function formatPrice(value) {
  const price = Number(value);
  if (!Number.isFinite(price)) return "";

  const formatted = Number.isInteger(price)
    ? String(price)
    : price.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");

  return `${formatted} грн`;
}

async function downloadProductImage(imageUrl) {
  let parsed;

  try {
    parsed = new URL(imageUrl);
  } catch {
    throw renderInputError("Product image URL is invalid", 500);
  }

  if (parsed.protocol !== "https:" || parsed.hostname !== "res.cloudinary.com") {
    throw renderInputError("Product image must be a Cloudinary HTTPS URL", 500);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PRODUCT_IMAGE_TIMEOUT_MS);

  try {
    const response = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        Accept: "image/*",
      },
    });

    if (!response.ok) {
      throw renderInputError(
        `Product image download failed with HTTP ${response.status}`,
        500,
      );
    }

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.startsWith("image/")) {
      throw renderInputError("Product image response is not an image", 500);
    }

    const buffer = Buffer.from(await response.arrayBuffer());

    if (!buffer.length) {
      throw renderInputError("Product image is empty", 500);
    }

    if (buffer.length > PRODUCT_IMAGE_MAX_BYTES) {
      throw renderInputError("Product image is too large", 500);
    }

    return buffer;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw renderInputError("Product image download timed out", 500);
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function buildTextOverlay({ story, product }) {
  const titleLines = wrapText(product.name, 25, 2);
  const bodyLines = wrapText(story.text, 39, 4);
  const ctaLines = wrapText(story.cta, 36, 2);

  const price = formatPrice(product.price);
  const oldPrice = formatPrice(product.oldPrice);
  const weight = cleanText(product.weight, 40);

  const titleSvg = svgTextLines({
    lines: titleLines,
    x: 90,
    y: 185,
    fontSize: 68,
    lineHeight: 82,
    fill: "#FFFFFF",
    weight: 750,
  });

  const bodySvg = svgTextLines({
    lines: bodyLines,
    x: 90,
    y: 1390,
    fontSize: 44,
    lineHeight: 58,
    fill: "#F3F6F4",
    weight: 450,
  });

  const ctaStartY = ctaLines.length > 1 ? 1708 : 1740;
  const ctaSvg = svgTextLines({
    lines: ctaLines,
    x: STORY_WIDTH / 2,
    y: ctaStartY,
    fontSize: 39,
    lineHeight: 50,
    fill: "#08130D",
    weight: 750,
    anchor: "middle",
  });

  const oldPriceSvg = oldPrice
    ? `<text x="90" y="1268" font-family="DejaVu Sans, Arial, sans-serif" ` +
      `font-size="36" font-weight="500" fill="#AAB2AD">${escapeXml(oldPrice)}</text>` +
      `<line x1="88" y1="1256" x2="${88 + Math.min(210, oldPrice.length * 22)}" y2="1256" ` +
      `stroke="#AAB2AD" stroke-width="4" stroke-linecap="round"/>`
    : "";

  const weightSvg = weight
    ? `<text x="990" y="1268" font-family="DejaVu Sans, Arial, sans-serif" ` +
      `font-size="36" font-weight="600" fill="#D7DED9" text-anchor="end">${escapeXml(weight)}</text>`
    : "";

  return Buffer.from(`
    <svg width="${STORY_WIDTH}" height="${STORY_HEIGHT}" viewBox="0 0 ${STORY_WIDTH} ${STORY_HEIGHT}"
      xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="topShade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#000000" stop-opacity="0.62"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0"/>
        </linearGradient>
        <linearGradient id="bottomShade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#000000" stop-opacity="0"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0.76"/>
        </linearGradient>
      </defs>

      <rect x="0" y="0" width="1080" height="390" fill="url(#topShade)"/>
      <rect x="0" y="1180" width="1080" height="740" fill="url(#bottomShade)"/>

      <text x="90" y="92" font-family="DejaVu Sans, Arial, sans-serif" font-size="26"
        font-weight="700" letter-spacing="5" fill="#53E889">KARAKATIZZA</text>
      <rect x="90" y="118" width="112" height="7" rx="3.5" fill="#53E889"/>

      ${titleSvg}

      <rect x="70" y="360" width="940" height="760" rx="52"
        fill="#050807" fill-opacity="0.28" stroke="#FFFFFF" stroke-opacity="0.09" stroke-width="2"/>

      <text x="90" y="1268" font-family="DejaVu Sans, Arial, sans-serif"
        font-size="78" font-weight="800" fill="#53E889">${escapeXml(price)}</text>
      ${oldPriceSvg}
      ${weightSvg}

      ${bodySvg}

      <rect x="90" y="1650" width="900" height="150" rx="38" fill="#53E889"/>
      ${ctaSvg}

      <text x="540" y="1870" font-family="DejaVu Sans, Arial, sans-serif"
        font-size="28" font-weight="600" fill="#FFFFFF" fill-opacity="0.72" text-anchor="middle">
        karakatizza.com
      </text>
    </svg>
  `);
}

export async function renderSmmStory({ backgroundBuffer, story, product }) {
  if (!Buffer.isBuffer(backgroundBuffer) || !backgroundBuffer.length) {
    throw renderInputError("Background PNG is required");
  }

  if (!story || typeof story !== "object") {
    throw renderInputError("Story is required");
  }

  if (!product || typeof product !== "object") {
    throw renderInputError("Product is required");
  }

  const backgroundMetadata = await sharp(backgroundBuffer, {
    failOn: "error",
  }).metadata();

  if (backgroundMetadata.format !== "png") {
    throw renderInputError("Background must be a real PNG image");
  }

  const productImageBuffer = await downloadProductImage(product.image);

  const productMetadata = await sharp(productImageBuffer, {
    failOn: "error",
  }).metadata();

  if (!productMetadata.width || !productMetadata.height) {
    throw renderInputError("Product image is invalid", 500);
  }

  const backgroundLayer = await sharp(backgroundBuffer)
    .resize({
      width: STORY_WIDTH,
      height: STORY_HEIGHT,
      fit: "cover",
      position: "centre",
    })
    .png()
    .toBuffer();

  const productLayer = await sharp(productImageBuffer)
    .rotate()
    .resize({
      width: PRODUCT_BOX_WIDTH,
      height: PRODUCT_BOX_HEIGHT,
      fit: "contain",
      position: "centre",
      withoutEnlargement: true,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();

  const overlay = buildTextOverlay({ story, product });

  return sharp(backgroundLayer)
    .composite([
      {
        input: productLayer,
        left: 90,
        top: 390,
      },
      {
        input: overlay,
        left: 0,
        top: 0,
      },
    ])
    .png({ compressionLevel: 9, adaptiveFiltering: true })
    .toBuffer();
}
