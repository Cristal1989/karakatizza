import express from "express";
import multer from "multer";
import { pool } from "../db.js";
import requireSmmToken from "../middleware/requireSmmToken.js";
import { renderSmmStory } from "../services/smmStoryRenderer.js";
import {
  createSmmProductMask,
  createSmmProductCutout,
} from "../services/smmProductMaskService.js";
import {
  getPlanById,
  validatePlan,
  savePlan,
  validPlanId,
  changePlanStatus,
} from "../services/smmPlanService.js";

const router = express.Router();

const productMaskUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 1,
    fileSize: 8 * 1024 * 1024,
  },
  fileFilter(req, file, callback) {
    const allowed = new Set([
      "image/jpeg",
      "image/png",
      "image/webp",
    ]);

    if (!allowed.has(file.mimetype)) {
      const error = new Error("Product image must be JPG, PNG or WebP");
      error.code = "INVALID_PRODUCT_IMAGE_TYPE";
      return callback(error);
    }

    return callback(null, true);
  },
});

function uploadProductMaskSource(req, res, next) {
  productMaskUpload.single("image")(req, res, (error) => {
    if (!error) return next();

    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        message: "Product image is too large",
      });
    }

    return res.status(400).json({
      message: error.message || "Invalid product image upload",
    });
  });
}

const renderUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 2,
    fileSize: 8 * 1024 * 1024,
  },
  fileFilter(req, file, callback) {
    if (!["background", "product"].includes(file.fieldname)) {
      const error = new Error("Unexpected render image field");
      error.code = "INVALID_RENDER_FIELD";
      return callback(error);
    }

    if (file.mimetype !== "image/png") {
      const error = new Error(
        file.fieldname === "product"
          ? "Product cutout must be PNG"
          : "Background must be PNG",
      );
      error.code = "INVALID_RENDER_IMAGE_TYPE";
      return callback(error);
    }

    return callback(null, true);
  },
});

function uploadRenderAssets(req, res, next) {
  renderUpload.fields([
    { name: "background", maxCount: 1 },
    { name: "product", maxCount: 1 },
  ])(req, res, (error) => {
    if (!error) return next();

    if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        message: "Render image is too large",
      });
    }

    return res.status(400).json({
      message: error.message || "Invalid render image upload",
    });
  });
}

function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("uk-UA");
}

function parseOptionalJsonObject(value, fieldName) {
  if (value === undefined || value === null || value === "") return null;

  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error();
    }

    return parsed;
  } catch {
    const error = new Error(`${fieldName} must be a JSON object`);
    error.statusCode = 400;
    throw error;
  }
}

router.post(
  "/product-mask",
  requireSmmToken,
  uploadProductMaskSource,
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      if (!req.file?.buffer?.length) {
        return res.status(400).json({
          message: "Product image is required in field: image",
        });
      }

      const mask = await createSmmProductMask(req.file.buffer);

      res.set({
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Content-Disposition": "inline; filename=product-mask.png",
        "X-SMM-Mask-Width": String(mask.width),
        "X-SMM-Mask-Height": String(mask.height),
        "X-SMM-Mask-Background-Pixels": String(mask.backgroundPixels),
      });

      return res.status(200).send(mask.buffer);
    } catch (error) {
      const statusCode = Number(error?.statusCode) || 500;

      console.error("POST /api/smm/product-mask failed:", error);

      return res.status(statusCode).json({
        message:
          statusCode >= 500
            ? "Не вдалося створити маску товару"
            : error.message || "Invalid product image",
      });
    }
  },
);

router.post(
  "/product-cutout",
  requireSmmToken,
  uploadProductMaskSource,
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      if (!req.file?.buffer?.length) {
        return res.status(400).json({
          message: "Product image is required in field: image",
        });
      }

      const cutout = await createSmmProductCutout(req.file.buffer);

      res.set({
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Content-Disposition": "inline; filename=product-cutout.png",
        "X-SMM-Cutout-Width": String(cutout.width),
        "X-SMM-Cutout-Height": String(cutout.height),
        "X-SMM-Cutout-Background-Pixels": String(cutout.backgroundPixels),
      });

      return res.status(200).send(cutout.buffer);
    } catch (error) {
      const statusCode = Number(error?.statusCode) || 500;

      console.error("POST /api/smm/product-cutout failed:", error);

      return res.status(statusCode).json({
        message:
          statusCode >= 500
            ? "Не вдалося вирізати товар"
            : error.message || "Invalid product image",
      });
    }
  },
);

router.post(
  "/render-story",
  requireSmmToken,
  uploadRenderAssets,
  async (req, res) => {
    res.set("Cache-Control", "no-store");

    try {
      const planId = String(req.body?.planId ?? "").trim();
      const storyIndex = String(req.body?.storyIndex ?? "").trim();
      const backgroundFile = req.files?.background?.[0] || null;
      const productFile = req.files?.product?.[0] || null;

      if (!validPlanId(planId)) {
        return res.status(400).json({
          message: "Invalid planId",
        });
      }

      if (storyIndex !== "0") {
        return res.status(400).json({
          message: "MVP supports only storyIndex=0",
        });
      }

      if (!backgroundFile?.buffer?.length) {
        return res.status(400).json({
          message: "Background PNG is required in field: background",
        });
      }

      const suppliedStory = parseOptionalJsonObject(req.body?.story, "story");
      const suppliedProduct = parseOptionalJsonObject(
        req.body?.product,
        "product",
      );

      const plan = await getPlanById(pool, planId);

      if (!plan) {
        return res.status(404).json({
          message: "SMM-план не знайдено",
        });
      }

      if (plan.status !== "approved") {
        return res.status(409).json({
          message: "SMM-план не схвалено",
          status: plan.status,
        });
      }

      const story = Array.isArray(plan.stories) ? plan.stories[0] : null;

      if (!story || typeof story !== "object") {
        return res.status(400).json({
          message: "Approved plan has no Story 1",
        });
      }

      if (suppliedStory) {
        const savedText = normalizeText(story.text);
        const suppliedText = normalizeText(suppliedStory.text);
        const savedCta = normalizeText(story.cta);
        const suppliedCta = normalizeText(suppliedStory.cta);

        if (
          (suppliedText && suppliedText !== savedText) ||
          (suppliedCta && suppliedCta !== savedCta)
        ) {
          return res.status(409).json({
            message: "Story payload does not match the approved plan",
          });
        }
      }

      let productId = String(req.body?.productId ?? suppliedProduct?.id ?? "").trim();

      if (!productId && Array.isArray(plan.products)) {
        const storyProductName = normalizeText(story.product);
        const exactPlanProduct = plan.products.find(
          (item) => normalizeText(item?.name) === storyProductName,
        );

        if (exactPlanProduct?.id !== undefined && exactPlanProduct?.id !== null) {
          productId = String(exactPlanProduct.id);
        }
      }

      if (!productId) {
        return res.status(400).json({
          message: "productId is required for Story 1",
        });
      }

      const planProduct = Array.isArray(plan.products)
        ? plan.products.find((item) => String(item?.id) === productId)
        : null;

      if (!planProduct) {
        return res.status(400).json({
          message: "Product is not attached to this SMM plan",
        });
      }

      if (normalizeText(story.product) !== normalizeText(planProduct.name)) {
        return res.status(400).json({
          message: "Story 1 must reference exactly one attached product",
        });
      }

      const productResult = await pool.query(
        `
          SELECT
            id::text AS id,
            name,
            price,
            old_price AS "oldPrice",
            image,
            weight,
            category,
            description
          FROM products
          WHERE id::text = $1
            AND is_visible = true
          LIMIT 1
        `,
        [productId],
      );

      const dbProduct = productResult.rows[0];

      if (!dbProduct) {
        return res.status(404).json({
          message: "Товар не знайдено або він прихований",
        });
      }

      if (!dbProduct.image) {
        return res.status(400).json({
          message: "У товару немає зображення",
        });
      }

      if (normalizeText(dbProduct.name) !== normalizeText(planProduct.name)) {
        return res.status(409).json({
          message: "Product name changed after SMM plan approval",
        });
      }

      const product = {
        id: dbProduct.id,
        name: dbProduct.name,
        image: dbProduct.image,
        price: Number(dbProduct.price),
        oldPrice:
          dbProduct.oldPrice !== null && dbProduct.oldPrice !== undefined
            ? Number(dbProduct.oldPrice)
            : null,
        weight: dbProduct.weight || "",
        category: dbProduct.category || "",
        description: dbProduct.description || "",
      };

      const png = await renderSmmStory({
        backgroundBuffer: backgroundFile.buffer,
        productImageBuffer: productFile?.buffer || null,
        story,
        product,
      });

      res.set({
        "Content-Type": "image/png",
        "Cache-Control": "no-store",
        "Content-Disposition": `inline; filename="smm-story-${plan.id}-1.png"`,
        "X-SMM-Plan-Id": String(plan.id),
        "X-SMM-Story-Index": "0",
        "X-SMM-Product-Source": productFile ? "uploaded-cutout" : "server-cutout-fallback",
      });

      return res.status(200).send(png);
    } catch (error) {
      const statusCode = Number(error?.statusCode) || 500;

      console.error("POST /api/smm/render-story failed:", error);

      return res.status(statusCode).json({
        message:
          statusCode >= 500
            ? "Не вдалося згенерувати SMM Story"
            : error.message || "Invalid render request",
      });
    }
  },
);

router.get("/plans/:id", requireSmmToken, async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (!validPlanId(req.params.id)) {
    return res.status(400).json({
      message: "Invalid plan id",
    });
  }

  try {
    const plan = await getPlanById(pool, req.params.id);

    if (!plan) {
      return res.status(404).json({
        message: "SMM-план не знайдено",
      });
    }

    return res.json(plan);
  } catch (error) {
    console.error("GET /api/smm/plans/:id failed:", error);

    return res.status(500).json({
      message: "Не вдалося отримати SMM-план",
    });
  }
});

router.post("/plans", requireSmmToken, async (req, res) => {
  const error = validatePlan(req.body);

  if (error) {
    return res.status(400).json({ message: error });
  }

  try {
    const plan = await savePlan(pool, req.body);
    return res.status(201).json(plan);
  } catch (error) {
    console.error("POST /api/smm/plans failed:", error);
    return res.status(500).json({
      message: "Не вдалося зберегти SMM-план",
    });
  }
});

router.patch("/plans/:id/status", requireSmmToken, async (req, res) => {
  if (!validPlanId(req.params.id)) {
    return res.status(400).json({
      message: "Invalid plan id",
    });
  }

  const body = req.body;

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({
      message: "Expected JSON object with status",
    });
  }

  const status = body.status;

  if (
    !["approved", "rejected", "regenerated"].includes(status) ||
    Object.keys(body).some((key) => key !== "status")
  ) {
    return res.status(400).json({
      message: "Expected status: approved, rejected or regenerated",
    });
  }

  try {
    const plan = await changePlanStatus(pool, req.params.id, status);

    if (!plan) {
      const existing = await pool.query(
        `
          SELECT status
          FROM smm_content_plans
          WHERE id = $1::bigint
          LIMIT 1
        `,
        [req.params.id],
      );

      if (!existing.rows[0]) {
        return res.status(404).json({
          message: "SMM-план не знайдено",
        });
      }

      return res.status(409).json({
        message: "SMM-план уже має фінальний статус",
        status: existing.rows[0].status,
      });
    }

    return res.json(plan);
  } catch (error) {
    console.error("PATCH /api/smm/plans/:id/status failed:", error);
    return res.status(500).json({
      message: "Не вдалося оновити статус SMM-плану",
    });
  }
});

export default router;
