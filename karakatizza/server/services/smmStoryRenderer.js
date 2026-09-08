import sharp from "sharp";
import fetch from "node-fetch";
import { createSmmProductCutout } from "./smmProductMaskService.js";

const STORY_WIDTH = 1080;
const STORY_HEIGHT = 1920;
const PRODUCT_STAGE_X = 72;
const PRODUCT_STAGE_Y = 330;
const PRODUCT_STAGE_WIDTH = 936;
const PRODUCT_STAGE_HEIGHT = 650;
const PRODUCT_IMAGE_MAX_BYTES = 12 * 1024 * 1024;
const PRODUCT_IMAGE_TIMEOUT_MS = 10000;

const COLORS = {
  white: "#FFFFFF",
  softWhite: "#F4F7F5",
  muted: "#B8C0BB",
  green: "#53E889",
  greenDark: "#0B2014",
};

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

function truncateAtWord(value, maxLength) {
  const text = cleanText(value, maxLength * 2);
  if (text.length <= maxLength) return text;

  const sliced = text.slice(0, maxLength + 1);
  const lastSpace = sliced.lastIndexOf(" ");
  const safe = lastSpace > Math.floor(maxLength * 0.72)
    ? sliced.slice(0, lastSpace)
    : sliced.slice(0, maxLength);

  return `${safe.trimEnd().replace(/[.,;:!?…-]+$/u, "")}…`;
}

function compactStoryText(value) {
  const text = cleanText(value, 700);
  if (!text) return "";

  const sentences = text
    .split(/(?<=[.!?])\s+/u)
    .map((part) => part.trim())
    .filter(Boolean);

  if (!sentences.length) return truncateAtWord(text, 180);

  let result = "";
  for (const sentence of sentences) {
    const candidate = result ? `${result} ${sentence}` : sentence;
    if (candidate.length > 180) break;
    result = candidate;
    if (result.length >= 115) break;
  }

  return truncateAtWord(result || text, 180);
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

  if (lines.length < maxLines && current) lines.push(current);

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
  fill = COLORS.white,
  weight = 500,
  anchor = "start",
  opacity = 1,
  letterSpacing = 0,
}) {
  return lines
    .map(
      (line, index) =>
        `<text x="${x}" y="${y + index * lineHeight}" ` +
        `font-family="DejaVu Sans, Arial, sans-serif" ` +
        `font-size="${fontSize}" font-weight="${weight}" ` +
        `letter-spacing="${letterSpacing}" fill="${fill}" fill-opacity="${opacity}" ` +
        `text-anchor="${anchor}">${escapeXml(line)}</text>`,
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
      headers: { Accept: "image/*" },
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

async function resolveProductCutout(productImageBuffer, product) {
  if (Buffer.isBuffer(productImageBuffer) && productImageBuffer.length) {
    const metadata = await sharp(productImageBuffer, { failOn: "error" }).metadata();

    if (metadata.format !== "png") {
      throw renderInputError("Product cutout must be a real PNG image");
    }

    if (!metadata.hasAlpha) {
      throw renderInputError("Product cutout PNG must contain transparency");
    }

    return productImageBuffer;
  }

  // Backward-compatible fallback while n8n is being migrated:
  // download the real DB image and perform the same deterministic cutout here.
  const source = await downloadProductImage(product.image);
  const cutout = await createSmmProductCutout(source);
  return cutout.buffer;
}

async function buildProductStage(productCutoutBuffer) {
  let trimmed;

  try {
    trimmed = await sharp(productCutoutBuffer, { failOn: "error" })
      .rotate()
      .trim({
        background: { r: 0, g: 0, b: 0, alpha: 0 },
        threshold: 6,
      })
      .png()
      .toBuffer();
  } catch {
    throw renderInputError("Product cutout is invalid");
  }

  const resized = await sharp(trimmed)
    .resize({
      width: PRODUCT_STAGE_WIDTH - 36,
      height: PRODUCT_STAGE_HEIGHT - 74,
      fit: "contain",
      position: "centre",
      withoutEnlargement: false,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();

  const metadata = await sharp(resized).metadata();
  const width = metadata.width;
  const height = metadata.height;

  if (!width || !height) {
    throw renderInputError("Product cutout is invalid");
  }

  const alpha = await sharp(resized)
    .ensureAlpha()
    .extractChannel(3)
    .blur(18)
    .linear(0.28, 0)
    .png()
    .toBuffer();

  const shadow = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: "#000000",
    },
  })
    .joinChannel(alpha)
    .png()
    .toBuffer();

  const stage = await sharp({
    create: {
      width: PRODUCT_STAGE_WIDTH,
      height: PRODUCT_STAGE_HEIGHT,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: shadow,
        gravity: "centre",
        top: 34,
        left: 18,
      },
    ])
    .png()
    .toBuffer();

  return sharp(stage)
    .composite([
      {
        input: resized,
        gravity: "centre",
      },
    ])
    .png()
    .toBuffer();
}

function buildLayoutOverlay({ story, product }) {
  const titleLines = wrapText(product.name, 27, 2);
  const bodyLines = wrapText(compactStoryText(story.text), 41, 4);
  const ctaLines = wrapText(story.cta, 34, 2);

  const price = formatPrice(product.price);
  const oldPrice = formatPrice(product.oldPrice);
  const weight = cleanText(product.weight, 30);

  const titleSvg = svgTextLines({
    lines: titleLines,
    x: 72,
    y: 194,
    fontSize: 60,
    lineHeight: 72,
    fill: COLORS.white,
    weight: 800,
  });

  const bodySvg = svgTextLines({
    lines: bodyLines,
    x: 72,
    y: 1286,
    fontSize: 41,
    lineHeight: 56,
    fill: COLORS.softWhite,
    weight: 450,
  });

  const ctaStartY = ctaLines.length > 1 ? 1690 : 1720;
  const ctaSvg = svgTextLines({
    lines: ctaLines,
    x: STORY_WIDTH / 2,
    y: ctaStartY,
    fontSize: 36,
    lineHeight: 46,
    fill: COLORS.greenDark,
    weight: 800,
    anchor: "middle",
  });

  const oldPriceSvg = oldPrice
    ? `<g opacity="0.65">
        <text x="74" y="1146" font-family="DejaVu Sans, Arial, sans-serif"
          font-size="31" font-weight="600" fill="${COLORS.muted}">${escapeXml(oldPrice)}</text>
        <line x1="72" y1="1136" x2="${72 + Math.min(170, oldPrice.length * 18)}" y2="1136"
          stroke="${COLORS.muted}" stroke-width="3.5" stroke-linecap="round"/>
      </g>`
    : "";

  const weightChip = weight
    ? `<g>
        <rect x="790" y="1068" width="218" height="86" rx="43"
          fill="#FFFFFF" fill-opacity="0.08" stroke="#FFFFFF" stroke-opacity="0.13"/>
        <text x="899" y="1125" font-family="DejaVu Sans, Arial, sans-serif"
          font-size="31" font-weight="700" fill="${COLORS.softWhite}" text-anchor="middle">${escapeXml(weight)}</text>
      </g>`
    : "";

  return Buffer.from(`
    <svg width="${STORY_WIDTH}" height="${STORY_HEIGHT}" viewBox="0 0 ${STORY_WIDTH} ${STORY_HEIGHT}"
      xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="topFade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#020403" stop-opacity="0.78"/>
          <stop offset="100%" stop-color="#020403" stop-opacity="0"/>
        </linearGradient>
        <linearGradient id="bottomFade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#020403" stop-opacity="0"/>
          <stop offset="100%" stop-color="#020403" stop-opacity="0.91"/>
        </linearGradient>
        <radialGradient id="productGlow" cx="0.50" cy="0.38" r="0.48">
          <stop offset="0%" stop-color="${COLORS.green}" stop-opacity="0.13"/>
          <stop offset="70%" stop-color="${COLORS.green}" stop-opacity="0.025"/>
          <stop offset="100%" stop-color="${COLORS.green}" stop-opacity="0"/>
        </radialGradient>
      </defs>

      <rect width="1080" height="1920" fill="url(#productGlow)"/>
      <rect x="0" y="0" width="1080" height="420" fill="url(#topFade)"/>
      <rect x="0" y="960" width="1080" height="960" fill="url(#bottomFade)"/>

      <text x="72" y="86" font-family="DejaVu Sans, Arial, sans-serif" font-size="24"
        font-weight="800" letter-spacing="5.5" fill="${COLORS.green}">KARAKATIZZA</text>
      <rect x="72" y="108" width="92" height="6" rx="3" fill="${COLORS.green}"/>

      ${titleSvg}

      <text x="72" y="1125" font-family="DejaVu Sans, Arial, sans-serif"
        font-size="76" font-weight="850" fill="${COLORS.green}">${escapeXml(price)}</text>
      ${oldPriceSvg}
      ${weightChip}

      <rect x="72" y="1218" width="936" height="1" fill="#FFFFFF" fill-opacity="0.11"/>
      ${bodySvg}

      <rect x="72" y="1624" width="936" height="154" rx="38" fill="${COLORS.green}"/>
      ${ctaSvg}

      <text x="540" y="1852" font-family="DejaVu Sans, Arial, sans-serif"
        font-size="27" font-weight="650" fill="#FFFFFF" fill-opacity="0.72" text-anchor="middle">
        karakatizza.com
      </text>
    </svg>
  `);
}

export async function renderSmmStory({
  backgroundBuffer,
  productImageBuffer = null,
  story,
  product,
}) {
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

  const productCutoutBuffer = await resolveProductCutout(
    productImageBuffer,
    product,
  );

  const backgroundLayer = await sharp(backgroundBuffer)
    .resize({
      width: STORY_WIDTH,
      height: STORY_HEIGHT,
      fit: "cover",
      position: "centre",
    })
    .png()
    .toBuffer();

  const productStage = await buildProductStage(productCutoutBuffer);
  const overlay = buildLayoutOverlay({ story, product });

  return sharp(backgroundLayer)
    .composite([
      {
        input: productStage,
        left: PRODUCT_STAGE_X,
        top: PRODUCT_STAGE_Y,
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
