import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import multer from "multer";
import { CloudinaryStorage } from "multer-storage-cloudinary";
import { v4 as uuidv4 } from "uuid";
import { fileURLToPath } from "url";
import compression from "compression";
import cloudinary from "./cloudinary.js";
import { pool, initDb } from "./db.js";
import deliveryRoutes from "./routes/delivery.js";
import promotionsRoutes from "./routes/promotions.js";
import giftRollRoutes, { readPublicGiftProduct } from "./routes/giftRoll.js";
import siteSettingsRoutes from "./routes/siteSettings.js";
import { isValidUaPhone } from "./utils/phone.js";
import { getTelegramCheckoutStatusByPhone, saveOrderToCrm, markTelegramGiftUsed } from "./services/crmService.js";
import { migrateOnlineRelay2, onlineRelayReady, retryRetainedOnlineOrder, saveWebsiteCheckout, startOnlineCleanup, startOnlineRelay, startTelegramRelay } from "./services/online-relay.mjs";
import { normalizeFulfillment } from "./services/online-order-snapshot.mjs";
import { changeRetailCategory, editWebsiteRetailProduct, retailBridgeReady, resolveWebsiteRetail, retailBridgeConfig,
  retailCategories, startRetailBridge, websiteRetailChange, websiteRetailStatus } from "./services/retail-bridge.mjs";
import crmRoutes from "./routes/crmRoutes.js";
import { startTelegramBot } from "./bot.js";
import adminAuthRoutes from "./routes/adminAuth.js";
import smmContextRoutes from "./routes/smmContext.js";
import smmPlansRoutes from "./routes/smmPlans.js";
import requireAdminAuth, { requireAdminQuery } from "./middleware/requireAdminAuth.js";
import { createPowerMenu, conflictResponse } from "./services/power-menu.mjs";
import powerMenuRoutes from "./routes/powerMenu.js";

dotenv.config();

const app = express();
app.use(compression());

await initDb();
const onlineReady=await onlineRelayReady(pool);
if(onlineReady){
  try{await migrateOnlineRelay2(pool);}
  catch(error){console.error('KARAPOS RELAY SCHEMA MIGRATION FAILED',String(error?.code??'unknown').replace(/[^a-z0-9_]/giu,'').slice(0,30));}
}
const checkoutIdentity=onlineReady&&process.env.KARAPOS_CHECKOUT_IDENTITY==="true";
let retailSettings=null;
if(process.env.KARAPOS_RETAIL_BRIDGE==="true"){
  if(await retailBridgeReady(pool)){
    try{retailSettings=retailBridgeConfig();}
    catch{retailSettings={exchange:false,publish:false};console.warn("KARAPOS RETAIL TRANSPORT CONFIGURATION INVALID");}
  }else console.warn("KARAPOS RETAIL BASELINE NOT READY");
}
let retailWorker;
const writeProduct=(...query)=>retailSettings?websiteRetailChange(pool,db=>db.query(...query)):pool.query(...query);
const powerMenu = createPowerMenu(pool, undefined, { initialObserve: true, retailCategories: Boolean(retailSettings) });
try { await powerMenu.init(); }
catch { console.warn("POWER MENU SETTINGS UNAVAILABLE"); }

function retailError(res,error){
  const messages={RETAIL_BINDING_REQUIRED:"Спочатку підтвердьте зіставлення каталогу",RETAIL_EDITOR_RELOAD:"Оновіть меню перед редагуванням товару",
    RETAIL_EDITOR_CONFLICT:"Товар змінився під час редагування. Оновіть меню: ваші зміни не були опубліковані",
    RETAIL_PRODUCT_MISSING:"Товар не знайдено",RETAIL_CATEGORY_UNMAPPED:"Категорію ще не зіставлено",
    RETAIL_CATEGORY_FIELDS:"Некоректні дані категорії",RETAIL_RESOLUTION_FIELDS:"Некоректні дані вирішення",
    RETAIL_OPERATION_STATE:"Стан операції змінився. Оновіть журнал",RETAIL_CREATE_CONFLICT_REVIEW:"Перевірте зіставлення нової позиції",
    RETAIL_OPERATION_NOT_FOUND:"Операцію не знайдено"};
  if(Object.hasOwn(messages,error?.code))return res.status(409).json({message:messages[error.code]});
  if(error?.code==='23514')return res.status(409).json({message:"Потрібні зіставлена категорія та підтверджена ціна"});
  console.warn("RETAIL ADMIN ERROR");
  return res.status(503).json({message:"Операція каталогу тимчасово недоступна"});
}

const allowedOrigins = [
  "https://karakatizza.com",
  "https://www.karakatizza.com",
  "http://localhost:5173",
  "http://localhost:3000",
];

const corsOptions = {
  origin(origin, callback) {
    if (!origin) return callback(null, true);

    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`CORS blocked for origin: ${origin}`));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
};

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

app.use(express.json());
app.use("/power-menu", powerMenuRoutes(powerMenu));

// ===== LEGACY REDIRECTS =====
const legacyRedirects = {
  "/контакты": "/contacts",
  "/контакты/": "/contacts",

  "/обратный-звонок": "/contacts",
  "/обратный-звонок/": "/contacts",

  "/menu/roll": "/rolls",
  "/menu/roll/": "/rolls",

  "/menu/maki": "/rolls",
  "/menu/maki/": "/rolls",

  "/menu/set": "/sets",
  "/menu/set/": "/sets",

  "/menu/salad": "/snacks",
  "/menu/salad/": "/snacks",

  "/menu/sushi-burger": "/snacks",
  "/menu/sushi-burger/": "/snacks",

  "/menu/sushi-boli": "/bowls",
  "/menu/sushi-boli/": "/bowls",

  "/menu/додатково": "/extras",
  "/menu/додатково/": "/extras",

  "/menu/napoi": "/drinks",
  "/menu/napoi/": "/drinks",

  "/menu/напої": "/drinks",
  "/menu/напої/": "/drinks",
};

Object.entries(legacyRedirects).forEach(([oldPath, newPath]) => {
  app.get(oldPath, (req, res) => {
    return res.redirect(301, newPath);
  });
});

app.get("/", (req, res) => {
  res.send("Server running");
});

app.use("/api/delivery", deliveryRoutes);
app.post('/api/admin/karapos-relay/:id/retry',requireAdminAuth,async(req,res)=>{
  if(req.body?.confirmed!==true)return res.status(400).json({error:'Підтвердьте повторну передачу'});
  try{
    const changed=await retryRetainedOnlineOrder(pool,Number(req.params.id),req.body.expectedFailure);
    return changed?res.json({ok:true}):res.status(409).json({error:'Замовлення потребує ручної звірки'});
  }catch{
    return res.status(503).json({error:'Черга замовлень тимчасово недоступна'});
  }
});
app.use("/promotions", promotionsRoutes(pool));
app.use("/gift-roll", giftRollRoutes(pool));
app.use("/api/crm", crmRoutes);
app.use("/site-settings", siteSettingsRoutes);
app.use("/admin-auth", adminAuthRoutes);
app.use("/api/smm", smmContextRoutes);
app.use("/api/smm", smmPlansRoutes);


const storage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => {
    const isBanner =
      file.fieldname === "image" || file.fieldname === "mobileImage";

    return {
      folder: isBanner ? "karakatizza/banners" : "karakatizza/products",
      allowed_formats: ["jpg", "jpeg", "png", "webp"],
      public_id: `${Date.now()}-${Math.round(Math.random() * 1e9)}`,
    };
  },
});

const upload = multer({ storage });

app.use("/api/settings", siteSettingsRoutes);

const PORT = process.env.PORT || 5000;

app.get("/products", (req, res, next) => {
  if (req.query.admin !== "1") return next();
  res.vary("Authorization");
  res.set("Cache-Control", "private, no-store");
  // Older public shopping carts request this URL to load the configured gift.
  if (!req.get("Authorization")) return next();
  return requireAdminAuth(req, res, next);
}, async (req, res) => {
  try {
    const isAdmin = req.admin?.role === "admin";

    const result = await pool.query(`
      SELECT
        id,
        name,
        price,
        old_price AS "oldPrice",
        category,
        description,
        image,
        weight,
        popular,
        promo_type AS "promoType",
        priority,
        discount_offer_eligible AS "discountOfferEligible",
        free_soy_sauce AS "freeSoySauce",
        free_ginger AS "freeGinger",
        free_wasabi AS "freeWasabi",
        is_visible AS "isVisible",
        is_hit AS "isHit",
        is_new AS "isNew",
        is_weekly_offer AS "isWeeklyOffer",
        roll_type AS "rollType"${isAdmin&&retailSettings?',karapos_archived AS "isArchived"':''}
      FROM products
      ${isAdmin ? "" : `WHERE is_visible = true${retailSettings?` AND NOT EXISTS (SELECT 1 FROM karapos_retail_categories c
        WHERE c.slug=products.category AND (c.archived OR NOT c.is_visible))`:''}`}
      ORDER BY priority ASC, created_at ASC
    `);

    const products = result.rows.map((p) => ({
      ...p,
      price: Number(p.price),
      oldPrice: p.oldPrice != null ? Number(p.oldPrice) : null,
      priority: Number(p.priority ?? 10),
      popular: !!p.popular,
      promoType: p.promoType || "none",
      discountOfferEligible: !!p.discountOfferEligible,
      freeSoySauce: Number(p.freeSoySauce || 0),
      freeGinger: Number(p.freeGinger || 0),
      freeWasabi: Number(p.freeWasabi || 0),
      isVisible: p.isVisible === true,
      isHit: p.isHit === true,
      isNew: p.isNew === true,
      isWeeklyOffer: p.isWeeklyOffer === true,
      weight: p.weight || "",
    }));

    if (!isAdmin && req.query.admin === "1") {
      const gift = await readPublicGiftProduct(pool);
      if (gift && !products.some(product => product.id === gift.id)) products.push(gift);
    }
    if (req.query.admin !== "1") res.set("Cache-Control", "public, max-age=120");
    return res.json(products);
  } catch (error) {
    console.error("GET /products ERROR:", error);
    return res.status(500).json({
      message: "Не вдалося отримати товари",
    });
  }
});

if(retailSettings){
  app.get('/catalog/categories',requireAdminQuery,async(req,res)=>{
    try{res.json(await retailCategories(pool,req.query.admin==='1'));}catch(error){retailError(res,error);}
  });
  app.post('/catalog/categories',requireAdminAuth,async(req,res)=>{
    try{const id=await changeRetailCategory(pool,req.body);retailWorker?.wake();res.json({id});}catch(error){retailError(res,error);}
  });
  app.get('/catalog/sync',requireAdminAuth,async(_req,res)=>{
    try{res.json(await websiteRetailStatus(pool));}catch(error){retailError(res,error);}
  });
  app.post('/catalog/sync/:id/resolve',requireAdminAuth,async(req,res)=>{
    try{
      if(req.body?.confirmed!==true)return res.status(400).json({message:'Підтвердьте рішення адміністратора'});
      if(req.body.choice==='remote'&&!retailSettings.publish)return res.status(409).json({message:'Публікацію змін на сайті призупинено'});
      const replacement=await resolveWebsiteRetail(pool,req.params.id,req.body.choice);
      retailWorker?.wake();res.json({replacement});
    }catch(error){retailError(res,error);}
  });
}

app.get("/banners", requireAdminQuery, async (req, res) => {
  try {
    const isAdmin = req.admin?.role === "admin";
    const result = await pool.query(`
      SELECT
        id,
        image,
        mobile_image AS "mobileImage",
        link,
        title,
        is_active AS "isActive",
        priority,
        ${isAdmin ? 'click_count AS "clickCount",' : ""}
        end_at AS "endAt"
      FROM banners
      ${isAdmin ? "" : "WHERE is_active = true"}
      ORDER BY priority ASC, created_at ASC
    `);

    const banners = result.rows.map((banner) => ({
      ...banner,
      isActive: !!banner.isActive,
      priority: Number(banner.priority ?? 10),
      ...(isAdmin ? { clickCount: Number(banner.clickCount ?? 0) } : {}),
      endAt: banner.endAt || null,
    }));

    if (!isAdmin) res.set("Cache-Control", "public, max-age=120");

    return res.json(banners);
  } catch (error) {
    return res.status(500).json({
      message: "Не вдалося отримати банери",
      error: error.message,
    });
  }
});

app.post(
  "/products",
  requireAdminAuth,
  upload.single("image"),
  async (req, res) => {
    try {
      const {
        name,
        price,
        category,
        description,
        popular,
        promoType,
        priority,
        discountOfferEligible,
        freeSoySauce,
        freeGinger,
        freeWasabi,
        weight,
        isVisible,
        isHit,
        isNew,
        isWeeklyOffer,
        oldPrice,
        rollType,
      } = req.body;

      if (!name || !price || !category) {
        return res.status(400).json({
          message: "Необхідні поля: name, price, category",
        });
      }

      const imageUrl = req.file?.path || "";

      const newProduct = {
        id: uuidv4(),
        name,
        price: Number(price),
        category,
        description: description || "",
        image: imageUrl,
        popular: popular === "true",
        promoType: promoType || "none",
        priority: Number(priority) || 10,
        discountOfferEligible: discountOfferEligible === "true",
        freeSoySauce: Number(freeSoySauce || 0),
        freeGinger: Number(freeGinger || 0),
        freeWasabi: Number(freeWasabi || 0),

        weight: weight || "",
        isVisible: isVisible === undefined ? true : isVisible === "true",
        isHit: isHit === "true",
        isNew: isNew === "true",
        isWeeklyOffer: isWeeklyOffer === "true",
        oldPrice:
          oldPrice !== undefined && oldPrice !== "" ? Number(oldPrice) : null,
        rollType: rollType || "",
      };

      await writeProduct(
        `
      INSERT INTO products (
  id,
  name,
  price,
  category,
  description,
  image,
  popular,
  promo_type,
  priority,
  discount_offer_eligible,
  free_soy_sauce,
  free_ginger,
  free_wasabi,
  weight,
  is_visible,
  is_hit,
  is_new,
  is_weekly_offer,
  old_price,
  roll_type
)
VALUES (
  $1,$2,$3,$4,$5,$6,$7,$8,$9,
  $10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20
)
      `,
        [
          newProduct.id,
          newProduct.name,
          newProduct.price,
          newProduct.category,
          newProduct.description,
          newProduct.image,
          newProduct.popular,
          newProduct.promoType,
          newProduct.priority,
          newProduct.discountOfferEligible,
          newProduct.freeSoySauce,
          newProduct.freeGinger,
          newProduct.freeWasabi,
          newProduct.weight,
          newProduct.isVisible,
          newProduct.isHit,
          newProduct.isNew,
          newProduct.isWeeklyOffer,
          newProduct.oldPrice,
          rollType || "",
        ],
      );

      retailWorker?.wake();
      return res.status(201).json({
        success: true,
        product: newProduct,
      });
    } catch (error) {
      if(retailSettings)return retailError(res,error);
      console.error("POST /products ERROR:", error);
      return res.status(500).json({
        message: "Не вдалося створити товар",
      });
    }
  },
);

app.post(
  "/banners",
  requireAdminAuth,
  upload.fields([
    { name: "image", maxCount: 1 },
    { name: "mobileImage", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const { link, title, isActive, priority, endAt } = req.body;

      const desktopFile = req.files?.image?.[0];
      const mobileFile = req.files?.mobileImage?.[0];

      if (!desktopFile) {
        return res.status(400).json({
          message: "Потрібно завантажити основний банер",
        });
      }

      const newBanner = {
        id: uuidv4(),
        image: desktopFile.path,
        mobileImage: mobileFile ? mobileFile.path : "",
        link: link || "#menu",
        title: title || "",
        isActive: isActive === "true",
        priority: Number(priority) || 10,
        endAt: endAt || null,
      };

      await pool.query(
        `INSERT INTO banners (
          id, image, mobile_image, link, title, is_active, priority, end_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          newBanner.id,
          newBanner.image,
          newBanner.mobileImage,
          newBanner.link,
          newBanner.title,
          newBanner.isActive,
          newBanner.priority,
          newBanner.endAt,
        ],
      );

      return res.status(201).json({
        success: true,
        banner: newBanner,
      });
    } catch (error) {
      console.error("POST BANNER ERROR:", error);

      return res.status(500).json({
        message: "Помилка створення банера",
        error: error.message,
      });
    }
  },
);

app.put("/products/:id", requireAdminAuth, (req, res) => {
  upload.single("image")(req, res, async (uploadError) => {
    if (uploadError) {
      console.error("UPLOAD PRODUCT ERROR:", uploadError);
      return res.status(500).json({
        message: "Помилка завантаження фото",
        error: uploadError.message,
      });
    }

    try {
      const { id } = req.params;

      const {
        name,
        price,
        category,
        description,
        popular,
        promoType,
        priority,
        discountOfferEligible,
        freeSoySauce,
        freeGinger,
        freeWasabi,
        weight,
        isVisible,
        isHit,
        isNew,
        isWeeklyOffer,
        oldPrice,
        rollType,
      } = req.body;

      if (!name || !price || !category) {
        return res.status(400).json({
          message: "Необхідні поля: name, price, category",
        });
      }

      const existing = await pool.query(
        `SELECT * FROM products WHERE id = $1`,
        [id],
      );

      if (existing.rows.length === 0) {
        return res.status(404).json({ message: "Товар не знайдено" });
      }

      const oldProduct = existing.rows[0];
      let imageUrl = oldProduct.image || "";

      if (req.file) {
        imageUrl = req.file.path || req.file.secure_url || oldProduct.image;

        if (
          oldProduct.image &&
          oldProduct.image.includes("res.cloudinary.com")
        ) {
          try {
            const parts = oldProduct.image.split("/");
            const uploadIndex = parts.findIndex((part) => part === "upload");
            const publicIdWithExt = parts.slice(uploadIndex + 2).join("/");
            const publicId = publicIdWithExt.replace(/\.[^/.]+$/, "");

            try {
              await cloudinary.uploader.destroy(publicId);
            } catch (err) {
              console.log("Cloudinary delete error:", err.message);
            }
          } catch (deleteError) {
            console.error(
              "Помилка видалення старого фото:",
              deleteError.message,
            );
          }
        }
      }

      const draftProduct = {
        id,
        name,
        price: Number(price),
        category,
        description: description || "",
        image: imageUrl,
        popular: popular === "true",
        promoType: promoType || "none",
        priority: Number(priority) || 10,
        discountOfferEligible: discountOfferEligible === "true",
        freeSoySauce: Number(freeSoySauce || 0),
        freeGinger: Number(freeGinger || 0),
        freeWasabi: Number(freeWasabi || 0),
        rollType: rollType || "",

        weight: weight || "",
        isVisible: isVisible === undefined ? true : isVisible === "true",
        isHit: isHit === "true",
        isNew: isNew === "true",
        isWeeklyOffer: isWeeklyOffer === "true",
        oldPrice:
          oldPrice !== undefined && oldPrice !== "" ? Number(oldPrice) : null,
      };

      const writeUpdate=async(db,updatedProduct)=>{
        await db.query(
        `
        UPDATE products
        SET
          name = $1,
          price = $2,
          category = $3,
          description = $4,
          image = $5,
          popular = $6,
          promo_type = $7,
          priority = $8,
          discount_offer_eligible = $9,
          free_soy_sauce = $10,
          free_ginger = $11,
          free_wasabi = $12,
          weight = $13,
          is_visible = $14,
          is_hit = $15,
          is_new = $16,
          is_weekly_offer = $17,
          old_price = $18,
          roll_type = $19${retailSettings?',karapos_archived=CASE WHEN $14 THEN false ELSE karapos_archived END,karapos_price_missing=false':''}
        WHERE id = $20
        `,
        [
          updatedProduct.name,
          updatedProduct.price,
          updatedProduct.category,
          updatedProduct.description,
          updatedProduct.image,
          updatedProduct.popular,
          updatedProduct.promoType,
          updatedProduct.priority,
          updatedProduct.discountOfferEligible,
          updatedProduct.freeSoySauce,
          updatedProduct.freeGinger,
          updatedProduct.freeWasabi,
          updatedProduct.weight,
          updatedProduct.isVisible,
          updatedProduct.isHit,
          updatedProduct.isNew,
          updatedProduct.isWeeklyOffer,
          updatedProduct.oldPrice,
          rollType || "",
          updatedProduct.id,
        ],
        );
        return updatedProduct;
      };
      let original=null;
      if(retailSettings){try{original=JSON.parse(req.body.retailBase||'null');}catch{/* Reload safely on malformed base. */}}
      const updatedProduct=retailSettings?await editWebsiteRetailProduct(pool,id,original,draftProduct,writeUpdate):
        await writeUpdate(pool,draftProduct);
      retailWorker?.wake();

      return res.json({
        success: true,
        product: updatedProduct,
      });
    } catch (error) {
      if(retailSettings)return retailError(res,error);
      console.error("PUT PRODUCT ERROR:", error);
      return res.status(500).json({
        message: "Не вдалося оновити товар",
      });
    }
  });
});

app.put(
  "/banners/:id",
  requireAdminAuth,
  upload.fields([
    { name: "image", maxCount: 1 },
    { name: "mobileImage", maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const { id } = req.params;
      const { link, title, isActive, priority, endAt } = req.body;

      const existing = await pool.query(`SELECT * FROM banners WHERE id = $1`, [
        id,
      ]);

      if (existing.rows.length === 0) {
        return res.status(404).json({
          message: "Банер не знайдено",
        });
      }

      const oldBanner = existing.rows[0];

      const desktopFile = req.files?.image?.[0];
      const mobileFile = req.files?.mobileImage?.[0];

      let imageUrl = oldBanner.image || "";
      let mobileImageUrl = oldBanner.mobile_image || "";

      if (desktopFile) {
        imageUrl = desktopFile.path;

        if (oldBanner.image && oldBanner.image.includes("res.cloudinary.com")) {
          try {
            const parts = oldBanner.image.split("/");
            const uploadIndex = parts.findIndex((part) => part === "upload");
            const publicIdWithExt = parts.slice(uploadIndex + 2).join("/");
            const publicId = publicIdWithExt.replace(/\.[^/.]+$/, "");
            await cloudinary.uploader.destroy(publicId);
          } catch (fileError) {
            console.error(
              "Помилка видалення старого desktop-банера:",
              fileError.message,
            );
          }
        }
      }

      if (mobileFile) {
        mobileImageUrl = mobileFile.path;

        if (
          oldBanner.mobile_image &&
          oldBanner.mobile_image.includes("res.cloudinary.com")
        ) {
          try {
            const parts = oldBanner.mobile_image.split("/");
            const uploadIndex = parts.findIndex((part) => part === "upload");
            const publicIdWithExt = parts.slice(uploadIndex + 2).join("/");
            const publicId = publicIdWithExt.replace(/\.[^/.]+$/, "");
            await cloudinary.uploader.destroy(publicId);
          } catch (fileError) {
            console.error(
              "Помилка видалення старого mobile-банера:",
              fileError.message,
            );
          }
        }
      }

      const updatedBanner = {
        id,
        image: imageUrl,
        mobileImage: mobileImageUrl,
        link: link || "#menu",
        title: title || "",
        isActive: isActive === "true",
        priority: Number(priority) || 10,
        endAt: endAt || null,
      };

      await pool.query(
        `UPDATE banners
         SET image = $1,
             mobile_image = $2,
             link = $3,
             title = $4,
             is_active = $5,
             priority = $6,
             end_at = $7
         WHERE id = $8`,
        [
          updatedBanner.image,
          updatedBanner.mobileImage,
          updatedBanner.link,
          updatedBanner.title,
          updatedBanner.isActive,
          updatedBanner.priority,
          updatedBanner.endAt,
          updatedBanner.id,
        ],
      );

      return res.json({
        success: true,
        banner: updatedBanner,
      });
    } catch (error) {
      console.error("PUT BANNER ERROR:", error);

      return res.status(500).json({
        message: "Помилка оновлення банера",
        error: error.message,
      });
    }
  },
);

app.delete("/products/:id", requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if(retailSettings){
      const archived=await writeProduct('UPDATE products SET is_visible=false,karapos_archived=true WHERE id=$1 RETURNING id',[id]);
      if(!archived.rowCount)return res.status(404).json({message:'Товар не знайдено'});
      retailWorker?.wake();
      return res.json({success:true,message:'Товар переміщено в архів'});
    }

    const existing = await pool.query(`SELECT * FROM products WHERE id = $1`, [
      id,
    ]);

    if (existing.rows.length === 0) {
      return res.status(404).json({
        message: "Товар не знайдено",
      });
    }

    const productToDelete = existing.rows[0];

    if (
      productToDelete.image &&
      productToDelete.image.includes("res.cloudinary.com")
    ) {
      try {
        const parts = productToDelete.image.split("/");
        const uploadIndex = parts.findIndex((part) => part === "upload");
        const publicIdWithExt = parts.slice(uploadIndex + 2).join("/");
        const publicId = publicIdWithExt.replace(/\.[^/.]+$/, "");

        await cloudinary.uploader.destroy(publicId);
      } catch (deleteError) {
        console.error(
          "Помилка видалення фото з Cloudinary:",
          deleteError.message,
        );
      }
    }

    await pool.query(`DELETE FROM products WHERE id = $1`, [id]);

    return res.json({
      success: true,
      message: "Товар видалено",
    });
  } catch (error) {
    if(retailSettings)return retailError(res,error);
    console.error("DELETE PRODUCT ERROR:", error);
    return res.status(500).json({
      message: "Не вдалося видалити товар",
      error: error.message,
    });
  }
});

app.delete("/banners/:id", requireAdminAuth, async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await pool.query(`SELECT * FROM banners WHERE id = $1`, [
      id,
    ]);

    if (existing.rows.length === 0) {
      return res.status(404).json({
        message: "Банер не знайдено",
      });
    }

    const bannerToDelete = existing.rows[0];

    for (const imageUrl of [
      bannerToDelete.image,
      bannerToDelete.mobile_image,
    ]) {
      if (imageUrl && imageUrl.includes("res.cloudinary.com")) {
        try {
          const parts = imageUrl.split("/");
          const uploadIndex = parts.findIndex((part) => part === "upload");
          const publicIdWithExt = parts.slice(uploadIndex + 2).join("/");
          const publicId = publicIdWithExt.replace(/\.[^/.]+$/, "");
          await cloudinary.uploader.destroy(publicId);
        } catch (fileError) {
          console.error(
            "Помилка видалення банера з Cloudinary:",
            fileError.message,
          );
        }
      }
    }

    await pool.query(`DELETE FROM banners WHERE id = $1`, [id]);

    return res.json({
      success: true,
      message: "Банер видалено",
    });
  } catch (error) {
    console.error("DELETE BANNER ERROR:", error);

    return res.status(500).json({
      message: "Не вдалося видалити банер",
      error: error.message,
    });
  }
});

app.post("/banners/:id/click", async (req, res) => {
  try {
    const { id } = req.params;

    await pool.query(
      `UPDATE banners
       SET click_count = click_count + 1
       WHERE id = $1`,
      [id],
    );

    return res.json({
      success: true,
    });
  } catch (error) {
    console.error("BANNER CLICK ERROR:", error);

    return res.status(500).json({
      message: "Не вдалося зарахувати клік",
      error: error.message,
    });
  }
});

app.put("/banners/reorder", requireAdminAuth, async (req, res) => {
  try {
    const { items } = req.body;

    if (!Array.isArray(items)) {
      return res.status(400).json({
        message: "Некоректний список банерів",
      });
    }

    for (const item of items) {
      await pool.query(
        `UPDATE banners
         SET priority = $1
         WHERE id = $2`,
        [Number(item.priority) || 10, item.id],
      );
    }

    return res.json({
      success: true,
      message: "Порядок банерів оновлено",
    });
  } catch (error) {
    console.error("BANNER REORDER ERROR:", error);

    return res.status(500).json({
      message: "Не вдалося оновити порядок банерів",
      error: error.message,
    });
  }
});

async function sendOrderTelegram(id, message) {
  if (!process.env.BOT_TOKEN || !process.env.CHAT_ID) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendMessage`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: process.env.CHAT_ID, text: id ? `Замовлення сайту № ${id}\n${message}` : message }),
    });
    if (!response.ok) console.warn("ORDER TELEGRAM STATUS", response.status);
    await response.body?.cancel().catch(() => {});
    return response.ok;
  } catch { console.warn("ORDER TELEGRAM DELIVERY UNAVAILABLE"); return false; }
}

app.post("/order", async (req, res) => {
  try {
    const hasCheckoutIdentity = checkoutIdentity && req.body.checkoutId !== undefined;
    let orderId = null;
    const {
      name,
      phone,
      address,
      comment,
      items,
      totalPrice,
      regularSticksCount,
      trainingSticksCount,
      sticksExtraPrice,
      entrance,
      paymentMethod,
      needExactTime,
      exactTime,
      condiments,
      telegramBonusMeta = null,

      visitorId = "",
      sessionId = "",
      landingPage = "",
      source = "",
      campaign = "",
      gclid = "",
      utmSource = "",
      utmCampaign = "",
    } = req.body;

    let sticksText = "";

    if (!isValidUaPhone(phone)) {
      return res.status(400).json({
        message: "Вкажіть коректний номер телефону України",
      });
    }

    if (!hasCheckoutIdentity && telegramBonusMeta?.applied === true) {
      const { activeGift, canUseGiftNow } = await getTelegramCheckoutStatusByPhone(pool, phone);
      if (!canUseGiftNow || Number(telegramBonusMeta.giftId) !== Number(activeGift?.id)) {
        return res.status(409).json({ message: "Бонус Telegram уже використано або він ще недоступний. Оновіть замовлення." });
      }
    }

    if ((regularSticksCount ?? 0) > 0 || (trainingSticksCount ?? 0) > 0) {
      sticksText = `🥢 Паличкu: звичайні: ${
        regularSticksCount ?? 0
      }, навчальні: ${trainingSticksCount ?? 0}`;
    }

    let message = `🆕 НОВЕ ЗАМОВЛЕННЯ\n\n`;

    message += `👤 Ім'я: ${name}\n`;
    message += `📞 Телефон: ${phone}\n`;
    message += `📍 Адреса: ${address}\n\n`;
    if (entrance) {
      message += `🏢 Під'їзд: ${entrance}\n`;
    }
    if (paymentMethod) {
      const paymentText =
        paymentMethod === "card"
          ? "Картка онлайн"
          : paymentMethod === "bank_transfer"
            ? "Переказ на карту"
            : "Готівка";

      message += `💳 Оплата: ${paymentText}\n`;
    }
    if (needExactTime && exactTime) {
      message += `⏰ На час: ${exactTime}\n`;
    }
    const structured=normalizeFulfillment(req.body.fulfillment,req.body.mode);
    if(structured){
      if(structured.floor) message += `🏢 Поверх: ${structured.floor}\n`;
      if(structured.apartment) message += `🚪 Квартира: ${structured.apartment}\n`;
      if(structured.date) message += `📅 Бажана дата: ${structured.date}\n`;
    }
    if (comment && comment.trim()) {
      message += `💬 Коментар: ${comment.trim()}\n`;
    }
    message += `🧾 Замовлення:\n\n`;

    items.forEach((item) => {
      const paidQuantity = item.paidQuantity ?? item.quantity ?? 0;
      const freeQuantity = item.freeQuantity ?? 0;
      const lineTotal = item.lineTotal ?? item.price * paidQuantity;

      let itemLine = `• ${item.name}`;

      if (item.isTelegramGift) {
        itemLine += `🎁`;
      }

      if (item.isDiscountOffer || item.discountLabel) {
        const label =
          item.discountLabel && item.discountLabel !== ""
            ? item.discountLabel
            : "-25%";

        itemLine += `(${label})`;
      }

      itemLine += `— ${item.quantity} шт`;

      if (freeQuantity > 0) {
        itemLine += `(${paidQuantity} платно + ${freeQuantity} 🎁 подарунок)`;
      }

      itemLine += `— ${lineTotal} грн\n`;

      message += itemLine;
    });

    if (sticksText) {
      message += `${sticksText}\n`;
    }

    if (condiments) {
      const {
        soySauceCount = 0,
        gingerCount = 0,
        wasabiCount = 0,
        extraSoyCount = 0,
        extraGingerCount = 0,
        extraWasabiCount = 0,
        extraPrice = 0,
      } = condiments;

      if (soySauceCount || gingerCount || wasabiCount) {
        message += `\n🍱 Додатки:\n`;

        if (soySauceCount) {
          message += `Соєвий соус: ${soySauceCount}`;
          if (extraSoyCount > 0) {
            message += `(${extraSoyCount} платно)`;
          }
          message += `\n`;
        }

        if (gingerCount) {
          message += `Імбир: ${gingerCount}`;
          if (extraGingerCount > 0) {
            message += `(${extraGingerCount} платно)`;
          }
          message += `\n`;
        }

        if (wasabiCount) {
          message += `Васабі: ${wasabiCount}`;
          if (extraWasabiCount > 0) {
            message += `(${extraWasabiCount} платно)`;
          }
          message += `\n`;
        }

        if (extraPrice > 0) {
          message += `💰 Додатково за соуси: ${extraPrice} грн\n`;
        }
      }
    }

    if (telegramBonusMeta?.applied) {
      let bonusBlock = `\n🎁 Telegram-бонус застосовано\n`;
      bonusBlock += `Назва: ${telegramBonusMeta.giftRollTitle || "Бонус"}\n`;
      message += bonusBlock;
    }

    message += `💰 Разом: ${totalPrice} грн`;

    if (!hasCheckoutIdentity) {
      await powerMenu.check(pool, { ...req.body, items, telegramBonusMeta });
      await sendOrderTelegram(null, message);
    }

    try {
      const crmPayload = {
        name,
        phone,
        mode: req.body.mode || "delivery",
        address,
        resolvedAddress: req.body.resolvedAddress || "",
        entrance,
        comment,
        paymentMethod,
        needExactTime,
        exactTime,
        totalPrice,
        items,
        condiments,
        regularSticksCount,
        trainingSticksCount,
        sticksExtraPrice,
        telegramBonusMeta,

        visitorId,
        sessionId,
        landingPage,
        source,
        campaign,
        gclid,
        utmSource,
        utmCampaign,
      };
      const crmResult = hasCheckoutIdentity
        ? await saveWebsiteCheckout(pool, { ...crmPayload, checkoutId: req.body.checkoutId, karaPosVersion: req.body.karaPosVersion,
            pickupDiscount: req.body.pickupDiscount, deliveryFee: req.body.deliveryFee,
            ...(req.body.fulfillment===undefined?{}:{fulfillment:req.body.fulfillment}) }, saveOrderToCrm, markTelegramGiftUsed,
          { capture: process.env.KARAPOS_RELAY_CAPTURE === "true", telegramMessage: message, checkAvailability: powerMenu.check })
        : await saveOrderToCrm(pool, crmPayload);
      orderId = crmResult?.order?.id || null;
      if (crmResult.duplicated) return res.json({ success:true, orderId, message:"Замовлення прийнято" });

      try {
        if (crmResult?.order?.id) {
          await pool.query(
            `
        INSERT INTO site_events (
          visitor_id,
          session_id,
          event_name,
          path,
          page_url,
          referrer,
          user_agent,
          device_type,
          order_id,
          landing_page,
          source,
          campaign,
          gclid,
          utm_source,
          utm_campaign,
          metadata,
          is_internal,
          is_test
        )
        VALUES (
          $1, $2, 'order_created', '/checkout', '/checkout', '',
          '', 'desktop', $3, $4, $5, $6, $7, $8, $9, $10::jsonb, FALSE, FALSE
        )
      `,
            [
              visitorId || `order_${Date.now()}`,
              sessionId || `session_${Date.now()}`,
              crmResult.order.id,
              landingPage || "",
              source || "direct",
              campaign || "",
              gclid || "",
              utmSource || "",
              utmCampaign || "",
              JSON.stringify({ totalPrice }),
            ],
          );
        }
      } catch (analyticsOrderError) {
        console.error(
          "ORDER_CREATED ANALYTICS INSERT ERROR:",
          analyticsOrderError,
        );
      }

      try {
        if (
          !hasCheckoutIdentity && crmResult?.order &&
          telegramBonusMeta?.applied === true &&
          telegramBonusMeta?.giftId
        ) {
          try {
            await markTelegramGiftUsed(pool, Number(telegramBonusMeta.giftId), phone);
          } catch (giftUseError) {
            console.error("ORDER AUTO USE ERROR", giftUseError);
            console.error(
              "ORDER AUTO USE ERROR MESSAGE",
              giftUseError?.message,
            );
          }
        }
      } catch (giftUseError) {
        console.error("TELEGRAM GIFT AUTO USE ERROR:", giftUseError);
      }
    } catch (crmError) {
      if (crmError?.code === "POWER_MENU_UNAVAILABLE") return res.status(409).json(conflictResponse(crmError));
      if (hasCheckoutIdentity && crmError?.code === "telegram_bonus_no_longer_available") {
        return res.status(409).json({ retryNew:true, message:"Бонус Telegram уже використано або він ще недоступний. Оновіть замовлення." });
      }
      if (hasCheckoutIdentity && crmError?.code === "checkout_id_reused" && Number.isSafeInteger(crmError.orderId)) {
        return res.status(409).json({ alreadyAccepted:true, orderId:crmError.orderId, message:"Попереднє замовлення вже прийнято." });
      }
      if (hasCheckoutIdentity && crmError?.code === "invalid_checkout_id") {
        return res.status(409).json({ retryNew:true, message:"Не вдалося підтвердити повтор замовлення. Оновіть сторінку." });
      }
      console.error("CRM SAVE FAILED", String(crmError?.code ?? "unknown").replace(/[^a-z0-9_]/giu, "").slice(0, 30));
      if (hasCheckoutIdentity) return res.status(503).json({ message:"Не вдалося зберегти замовлення. Спробуйте ще раз." });
    }

    return res.json({
      success: true,
      orderId,
      message: "Замовлення прийнято",
    });
  } catch (error) {
    if (error?.code === "POWER_MENU_UNAVAILABLE") return res.status(409).json(conflictResponse(error));
    console.error("ORDER REQUEST FAILED", String(error?.code ?? "unknown").replace(/[^a-z0-9_]/giu, "").slice(0, 30));

    return res.status(500).json({
      message: "Помилка при оформленні замовлення",
    });
  }
});

app.use((err, req, res, next) => {
  console.error("GLOBAL SERVER ERROR:");
  console.error(err);

  return res.status(500).json({
    message: "Внутрішня помилка сервера",
    error: err?.message || "Unknown error",
  });
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientDistPath = path.join(__dirname, "../client/dist");

app.use(express.static(clientDistPath));

app.get("*", (req, res) => {
  res.sendFile(path.join(clientDistPath, "index.html"));
});

initDb()
  .then(() => {
    if(onlineReady)startOnlineCleanup(pool);
    if(checkoutIdentity)startOnlineRelay(pool);
    if(retailSettings?.exchange)retailWorker=startRetailBridge(pool,retailSettings);
    if (onlineReady && process.env.BOT_TOKEN && process.env.CHAT_ID) startTelegramRelay(pool,sendOrderTelegram);
    app.listen(PORT, () => {
      console.log(`Server running on PORT=${PORT}`);
      if (process.env.ENABLE_TELEGRAM_BOT === "true") startTelegramBot();
      else console.log("Telegram bot disabled");
    });
  })
  .catch((error) => {
    console.error("DB INIT ERROR:", error);
    process.exit(1);
  });
