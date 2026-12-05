import express from "express";
import { pool } from "../db.js";
import {
  issueTelegramGift,
  getActiveTelegramGiftByPhone,
  getTelegramCheckoutStatusByPhone,
  markTelegramGiftUsed,
  linkTelegramToCustomerByPhone,
  getTelegramGiftsByTelegramUserId,
  getTelegramCustomersForBroadcast,
  saveTelegramBroadcastHistory,
  getTelegramBroadcastHistory,
  getTelegramBroadcastCount,
} from "../services/crmService.js";
import { sendTelegramTextToUser, sendTelegramTextToMany } from "../bot.js";
import { normalizeUaPhone } from "../utils/phone.js";
import requireAdminAuth from "../middleware/requireAdminAuth.js";
import { requireTelegramBot } from "../middleware/telegramBotAccess.js";
import {
  createCheckoutDraft,
  getCheckoutDraftByToken,
  deleteCheckoutDraftByToken,
} from "../services/checkoutDraftService.js";

const router = express.Router();

router.get("/customers", requireAdminAuth, async (req, res) => {
  try {
    const {
      search = "",
      orderType = "all",
      telegram = "all",
      inactiveDays = "",
      minTotalSpent = "",
      minLastOrderAmount = "",
    } = req.query;

    const conditions = [];
    const values = [];
    let paramIndex = 1;

    if (search.trim()) {
      conditions.push(`
        (
          phone ILIKE $${paramIndex}
          OR phone_normalized ILIKE $${paramIndex}
          OR name ILIKE $${paramIndex}
        )
      `);
      values.push(`%${search.trim()}%`);
      paramIndex++;
    }

    if (orderType === "first") {
      conditions.push(`orders_count = 1`);
    }

    if (orderType === "repeat") {
      conditions.push(`orders_count > 1`);
    }

    if (telegram === "yes") {
      conditions.push(`is_telegram_subscribed = true`);
    }

    if (telegram === "no") {
      conditions.push(`is_telegram_subscribed = false`);
    }

    if (inactiveDays && !Number.isNaN(Number(inactiveDays))) {
      conditions.push(`
        COALESCE(last_order_at, first_order_at, created_at) < NOW() - ($${paramIndex} * INTERVAL '1 day')
      `);
      values.push(Number(inactiveDays));
      paramIndex++;
    }

    if (minTotalSpent && !Number.isNaN(Number(minTotalSpent))) {
      conditions.push(`total_spent >= $${paramIndex}`);
      values.push(Number(minTotalSpent));
      paramIndex++;
    }

    if (minLastOrderAmount && !Number.isNaN(Number(minLastOrderAmount))) {
      conditions.push(`last_order_amount >= $${paramIndex}`);
      values.push(Number(minLastOrderAmount));
      paramIndex++;
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const result = await pool.query(
      `
      SELECT
        id,
        phone,
        phone_normalized,
        name,
        telegram_user_id,
        telegram_username,
        telegram_first_name,
        is_telegram_subscribed,
        is_phone_confirmed,
        first_order_at,
        last_order_at,
        orders_count,
        total_spent,
        last_order_amount,
        created_at,
        updated_at,
        DATE_PART('day', NOW() - COALESCE(last_order_at, first_order_at, created_at))::int AS inactive_days,
        CASE
          WHEN orders_count > 0
            THEN ROUND((total_spent / orders_count)::numeric, 2)
          ELSE 0
        END AS avg_check
      FROM customers
      ${whereClause}
      ORDER BY last_order_at DESC NULLS LAST, id DESC
      `,
      values
    );

    res.json({
      success: true,
      customers: result.rows,
    });
  } catch (error) {
    res.status(500).json({
      message: "Помилка завантаження клієнтів",
      error: error?.message || "Unknown error",
    });
  }
});

router.get("/customers/:id/orders", requireAdminAuth, async (req, res) => {
  try {
    const customerId = Number(req.params.id);

    if (!customerId) {
      return res.status(400).json({
        message: "Некоректний ID клієнта",
      });
    }

    const customerResult = await pool.query(
      `
      SELECT
        id,
        phone,
        phone_normalized,
        name,
        telegram_user_id,
        telegram_username,
        telegram_first_name,
        is_telegram_subscribed,
        is_phone_confirmed,
        first_order_at,
        last_order_at,
        orders_count,
        total_spent,
        last_order_amount
      FROM customers
      WHERE id = $1
      LIMIT 1
      `,
      [customerId]
    );

    if (customerResult.rows.length === 0) {
      return res.status(404).json({
        message: "Клієнта не знайдено",
      });
    }

    const ordersResult = await pool.query(
      `
      SELECT
        id,
        customer_id,
        phone,
        phone_normalized,
        name,
        mode,
        address,
        resolved_address,
        entrance,
        comment,
        payment_method,
        need_exact_time,
        exact_time,
        total_amount,
        items_json,
        items_summary,
        condiments_json,
        regular_sticks_count,
        training_sticks_count,
        sticks_extra_price,
        status,
        source,
        gift_roll_applied,
        gift_roll_id,
        gift_roll_title,
        created_at
        FROM orders
        WHERE customer_id = $1
           OR phone = $2
           OR phone_normalized = $3
        ORDER BY created_at DESC, id DESC
      `,
      [
        customerId,
        customerResult.rows[0].phone,
        customerResult.rows[0].phone_normalized,
      ]
    );

    res.json({
      success: true,
      customer: customerResult.rows[0],
      orders: ordersResult.rows,
    });
  } catch (error) {
    console.error("CRM CUSTOMER ORDERS ERROR:", error);
    res.status(500).json({
      message: "Помилка завантаження замовлень клієнта",
    });
  }
});

router.get("/telegram-gifts/active/:phone", requireTelegramBot, async (req, res) => {
  try {
    const { phone } = req.params;

    const gift = await getActiveTelegramGiftByPhone(pool, phone);

    return res.json({
      success: true,
      gift: gift || null,
    });
  } catch (error) {
    console.error("CRM TELEGRAM GIFT ACTIVE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати активний подарунок",
      error: error?.message || "Unknown error",
    });
  }
});

router.post("/telegram-gifts/issue", requireTelegramBot, async (req, res) => {
  try {
    const {
      customerId = null,
      phone,
      giftRollId = "",
      giftRollTitle = "",
      comment = "",
    } = req.body || {};

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "Потрібен номер телефону",
      });
    }

    const result = await issueTelegramGift(pool, {
      customerId,
      phone,
      giftRollId,
      giftRollTitle,
      comment,
    });

    return res.json({
      success: true,
      created: result.created,
      reason: result.reason,
      gift: result.gift || null,
    });
  } catch (error) {
    console.error("CRM TELEGRAM GIFT ISSUE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося видати telegram-подарунок",
      error: error?.message || "Unknown error",
    });
  }
});

router.post("/telegram-gifts/use", requireAdminAuth, async (req, res) => {
  try {
    const { giftId } = req.body || {};

    if (!giftId) {
      return res.status(400).json({
        success: false,
        message: "Потрібен giftId",
      });
    }

    const gift = await markTelegramGiftUsed(pool, giftId);

    if (!gift) {
      return res.status(404).json({
        success: false,
        message: "Активний подарунок не знайдено або вже використаний",
      });
    }

    return res.json({
      success: true,
      gift,
    });
  } catch (error) {
    console.error("CRM TELEGRAM GIFT USE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося списати telegram-подарунок",
      error: error?.message || "Unknown error",
    });
  }
});

router.post("/telegram/link", requireTelegramBot, async (req, res) => {
  try {
    const {
      phone,
      telegramUserId,
      telegramUsername = "",
      telegramFirstName = "",
    } = req.body || {};

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "Потрібен номер телефону",
      });
    }

    if (!telegramUserId) {
      return res.status(400).json({
        success: false,
        message: "Потрібен telegramUserId",
      });
    }

    const result = await linkTelegramToCustomerByPhone(pool, {
      phone,
      telegramUserId,
      telegramUsername,
      telegramFirstName,
    });

    if (result?.reason === "pending_until_first_order") {
      return res.json({
        success: true,
        linked: false,
        reason: "pending_until_first_order",
        message: "Telegram буде прив'язаний після першого замовлення",
        customer: null,
        pendingLink: result.pendingLink || null,
      });
    }

    if (!result.linked) {
      return res.status(404).json({
        success: false,
        reason: result.reason,
        message: "Клієнта з таким номером не знайдено",
        customer: null,
      });
    }

    return res.json({
      success: true,
      linked: true,
      reason: result.reason,
      customer: result.customer,
    });
  } catch (error) {
    console.error("CRM TELEGRAM LINK ERROR", error?.code || "UNKNOWN");

    return res.status(500).json({
      success: false,
      message: "Не вдалося прив'язати Telegram до клієнта",
      error: error?.message || "Unknown error",
    });
  }
});

router.get("/telegram/bonus/:telegramUserId", requireAdminAuth, async (req, res) => {
  try {
    const { telegramUserId } = req.params;

    if (!telegramUserId) {
      return res.status(400).json({
        success: false,
        message: "Потрібен telegramUserId",
      });
    }

    const result = await getTelegramGiftsByTelegramUserId(pool, telegramUserId);

    const activeGift =
      result.gifts.find((gift) => gift.status === "issued") || null;

    const usedGift =
      result.gifts.find((gift) => gift.status === "used") || null;

    return res.json({
      success: true,
      customer: result.customer,
      activeGift,
      usedGift,
      gifts: result.gifts,
    });
  } catch (error) {
    console.error("CRM TELEGRAM BONUS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати дані по бонусу",
      error: error?.message || "Unknown error",
    });
  }
});

router.post("/telegram/send-one", requireAdminAuth, async (req, res) => {
  try {
    const { telegramUserId, text } = req.body || {};

    if (!telegramUserId) {
      return res.status(400).json({
        success: false,
        message: "Потрібен telegramUserId",
      });
    }

    if (!text || !text.trim()) {
      return res.status(400).json({
        success: false,
        message: "Потрібен текст повідомлення",
      });
    }

    const customerResult = await pool.query(
      `
        SELECT
          id,
          name,
          telegram_user_id
        FROM customers
        WHERE telegram_user_id = $1
        ORDER BY id DESC
        LIMIT 1
      `,
      [String(telegramUserId)]
    );

    const customer = customerResult.rows[0] || null;

    const result = await sendTelegramTextToUser(telegramUserId, text, {
      name: customer?.name || "",
    });

    return res.json({
      success: true,
      message: "Повідомлення відправлено",
      result,
    });
  } catch (error) {
    console.error("CRM TELEGRAM SEND ONE ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Не вдалося відправити повідомлення",
      error: error?.message || "Unknown error",
    });
  }
});

router.post("/telegram/send-broadcast", requireAdminAuth, async (req, res) => {
  try {
    const {
      text,
      search = "",
      orderType = "all",
      inactiveDays = "",
      minTotalSpent = "",
      minLastOrderAmount = "",
    } = req.body || {};

    if (!text || !text.trim()) {
      return res.status(400).json({
        success: false,
        message: "Потрібен текст повідомлення",
      });
    }

    const customers = await getTelegramCustomersForBroadcast(pool, {
      search,
      orderType,
      telegram: "with",
      inactiveDays,
      minTotalSpent,
      minLastOrderAmount,
    });

    const sendResults = await sendTelegramTextToMany(customers, text);

    const sentCount = sendResults.filter((item) => item.success).length;
    const failedCount = sendResults.filter((item) => !item.success).length;

    const filters = {
      search,
      orderType,
      inactiveDays,
      minTotalSpent,
      minLastOrderAmount,
    };

    await saveTelegramBroadcastHistory(pool, {
      text,
      filters,
      recipientsCount: customers.length,
      sentCount,
      failedCount,
      results: sendResults,
    });

    return res.json({
      success: true,
      total: customers.length,
      sentCount,
      failedCount,
      results: sendResults,
    });
  } catch (error) {
    console.error("CRM TELEGRAM BROADCAST ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Не вдалося виконати розсилку",
      error: error?.message || "Unknown error",
    });
  }
});

router.post("/telegram/broadcast-count", requireAdminAuth, async (req, res) => {
  try {
    const {
      search = "",
      orderType = "all",
      inactiveDays = "",
      minTotalSpent = "",
      minLastOrderAmount = "",
    } = req.body || {};

    const count = await getTelegramBroadcastCount(pool, {
      search,
      orderType,
      inactiveDays,
      minTotalSpent,
      minLastOrderAmount,
    });

    return res.json({
      success: true,
      count,
    });
  } catch (error) {
    console.error("CRM TELEGRAM BROADCAST COUNT ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Не вдалося порахувати отримувачів розсилки",
      error: error?.message || "Unknown error",
    });
  }
});

router.get(
  "/telegram/broadcast-history",
  requireAdminAuth,
  async (req, res) => {
    try {
      const limit = Number(req.query.limit || 20);

      const items = await getTelegramBroadcastHistory(pool, limit);

      return res.json({
        success: true,
        items,
      });
    } catch (error) {
      console.error("CRM TELEGRAM BROADCAST HISTORY ERROR:", error);

      return res.status(500).json({
        success: false,
        message: "Не вдалося отримати історію розсилок",
        error: error?.message || "Unknown error",
      });
    }
  }
);

router.get("/telegram/customer/:telegramUserId", requireTelegramBot, async (req, res) => {
  try {
    const { telegramUserId } = req.params;

    if (!telegramUserId) {
      return res.status(400).json({
        success: false,
        message: "Потрібен telegramUserId",
      });
    }

    const result = await pool.query(
      `
        SELECT
          id,
          name,
          phone,
          telegram_user_id,
          telegram_username,
          telegram_first_name,
          is_telegram_subscribed,
          is_phone_confirmed
        FROM customers
        WHERE telegram_user_id = $1
        ORDER BY id DESC
        LIMIT 1
      `,
      [String(telegramUserId)]
    );

    return res.json({
      success: true,
      customer: result.rows[0] || null,
    });
  } catch (error) {
    console.error("CRM TELEGRAM CUSTOMER BY USER ID ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати клієнта Telegram",
      error: error?.message || "Unknown error",
    });
  }
});

router.post(
  "/telegram-gifts/issue-test",
  requireAdminAuth,
  async (req, res) => {
    try {
      const {
        customerId = null,
        phone = "",
        giftRollId = "telegram-test-bonus",
        giftRollTitle = "Тестовий бонус",
        comment = "Manual test bonus",
      } = req.body || {};

      const phoneNormalized = normalizeUaPhone(phone);

      if (!phoneNormalized) {
        return res.status(400).json({
          success: false,
          message: "Потрібен коректний номер телефону",
        });
      }

      let resolvedCustomerId = customerId ? Number(customerId) : null;

      if (!resolvedCustomerId) {
        const customerResult = await pool.query(
          `
          SELECT id
          FROM customers
          WHERE phone_normalized = $1
          LIMIT 1
        `,
          [phoneNormalized]
        );

        if (!customerResult.rows.length) {
          return res.status(404).json({
            success: false,
            message: "Клієнта з таким номером не знайдено",
          });
        }

        resolvedCustomerId = customerResult.rows[0].id;
      }

      const activeResult = await pool.query(
        `
        SELECT
          id,
          customer_id,
          phone_normalized,
          gift_roll_id,
          gift_roll_title,
          status,
          source,
          comment,
          issued_at,
          used_at,
          created_at,
          updated_at
        FROM telegram_gifts
        WHERE phone_normalized = $1
          AND status = 'issued'
        ORDER BY created_at DESC
        LIMIT 1
      `,
        [phoneNormalized]
      );

      if (activeResult.rows.length) {
        return res.json({
          success: true,
          created: false,
          reason: "active_gift_exists",
          gift: activeResult.rows[0],
        });
      }

      const insertResult = await pool.query(
        `
        INSERT INTO telegram_gifts (
          customer_id,
          phone_normalized,
          gift_roll_id,
          gift_roll_title,
          status,
          source,
          comment,
          issued_at,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, 'issued', 'telegram', $5, NOW(), NOW(), NOW())
        RETURNING
          id,
          customer_id,
          phone_normalized,
          gift_roll_id,
          gift_roll_title,
          status,
          source,
          comment,
          issued_at,
          used_at,
          created_at,
          updated_at
      `,
        [
          resolvedCustomerId,
          phoneNormalized,
          giftRollId || "telegram-test-bonus",
          giftRollTitle || "Тестовий бонус",
          comment || "Manual test bonus",
        ]
      );

      return res.json({
        success: true,
        created: true,
        gift: insertResult.rows[0],
      });
    } catch (error) {
      console.error("ISSUE TEST TELEGRAM GIFT ERROR:", error);
      return res.status(500).json({
        success: false,
        message: "Не вдалося видати тестовий бонус",
        error: error?.message || "Unknown error",
      });
    }
  }
);

router.post("/telegram-gifts/use-active", requireAdminAuth, async (req, res) => {
  try {
    const { phone = "" } = req.body || {};

    const phoneNormalized = normalizeUaPhone(phone);

    if (!phoneNormalized) {
      return res.status(400).json({
        success: false,
        message: "Потрібен коректний номер телефону",
      });
    }

    const activeResult = await pool.query(
      `
        SELECT id
        FROM telegram_gifts
        WHERE phone_normalized = $1
          AND status = 'issued'
        ORDER BY created_at DESC
        LIMIT 1
      `,
      [phoneNormalized]
    );

    if (!activeResult.rows.length) {
      return res.json({
        success: true,
        updated: false,
        message: "Активного бонусу для цього номера немає",
      });
    }

    const giftId = activeResult.rows[0].id;

    const updateResult = await pool.query(
      `
        UPDATE telegram_gifts
        SET
          status = 'used',
          used_at = NOW(),
          updated_at = NOW()
        WHERE id = $1
        RETURNING
          id,
          customer_id,
          phone_normalized,
          gift_roll_id,
          gift_roll_title,
          status,
          source,
          comment,
          issued_at,
          used_at,
          created_at,
          updated_at
      `,
      [giftId]
    );

    return res.json({
      success: true,
      updated: true,
      gift: updateResult.rows[0],
    });
  } catch (error) {
    console.error("USE ACTIVE TELEGRAM GIFT ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося списати активний бонус",
      error: error?.message || "Unknown error",
    });
  }
});

router.get("/telegram-checkout-status/:phone", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const { phone } = req.params;

    const status = await getTelegramCheckoutStatusByPhone(pool, phone);

    const gift = status.activeGift;
    return res.json({
      success: true,
      telegramLinked: status.telegramLinked,
      phoneConfirmed: status.phoneConfirmed,
      pendingUntilFirstOrder: status.pendingUntilFirstOrder,
      canUseGiftNow: status.canUseGiftNow,
      ordersLeftUntilGift: status.ordersLeftUntilGift === null ? null : Number(status.ordersLeftUntilGift > 0),
      // Existing checkout tabs compare these two fields before adding a gift.
      // Report eligibility without disclosing the actual number of past orders.
      ordersCount: 0,
      activeGift: gift ? {
        id: gift.id,
        gift_roll_id: gift.gift_roll_id,
        gift_roll_title: gift.gift_roll_title,
        status: gift.status,
        available_after_orders_count: status.canUseGiftNow ? 0 : 1,
      } : null,
    });
  } catch (error) {
    console.error("TELEGRAM CHECKOUT STATUS ERROR", error?.code || "UNKNOWN");

    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати статус Telegram-бонусу",
    });
  }
});

router.get("/telegram-gifts/history/:phone", requireTelegramBot, async (req, res) => {
  try {
    const rawPhone = req.params.phone || "";
    const phoneNormalized = normalizeUaPhone(rawPhone);

    if (!phoneNormalized) {
      return res.json({
        success: true,
        gifts: [],
      });
    }

    const result = await pool.query(
      `
        SELECT
          id,
          customer_id,
          phone_normalized,
          gift_roll_id,
          gift_roll_title,
          status,
          source,
          comment,
          issued_at,
          used_at,
          created_at,
          updated_at
        FROM telegram_gifts
        WHERE phone_normalized = $1
        ORDER BY created_at DESC, id DESC
      `,
      [phoneNormalized]
    );

    return res.json({
      success: true,
      gifts: result.rows,
    });
  } catch (error) {
    console.error("TELEGRAM GIFTS HISTORY ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати історію бонусів",
      error: error?.message || "Unknown error",
    });
  }
});

router.get("/customers/:id/bonus-history", requireAdminAuth, async (req, res) => {
  try {
    const customerId = Number(req.params.id);

    if (!customerId) {
      return res.status(400).json({
        success: false,
        message: "Некоректний ID клієнта",
      });
    }

    const result = await pool.query(
      `
        SELECT
          id,
          customer_id,
          phone_normalized,
          gift_roll_id,
          gift_roll_title,
          status,
          source,
          comment,
          issued_at,
          used_at,
          created_at,
          updated_at
        FROM telegram_gifts
        WHERE customer_id = $1
        ORDER BY created_at DESC, id DESC
      `,
      [customerId]
    );

    return res.json({
      success: true,
      gifts: result.rows,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Не вдалося завантажити історію бонусів",
      error: error?.message || "Unknown error",
    });
  }
});

router.post("/telegram/reset-test-user", requireAdminAuth, async (req, res) => {
  try {
    const { phone } = req.body;

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "Не вказано номер телефону",
      });
    }

    const phoneNormalized = normalizeUaPhone(phone);

    if (!phoneNormalized) {
      return res.status(400).json({
        success: false,
        message: "Некоректний номер телефону",
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const customerResult = await client.query(
        `
          SELECT id, name, phone, phone_normalized
          FROM customers
          WHERE phone_normalized = $1
             OR phone = $2
          ORDER BY id DESC
          LIMIT 1
        `,
        [phoneNormalized, phone]
      );

      const customer = customerResult.rows[0] || null;

      await client.query(
        `
          DELETE FROM telegram_gifts
          WHERE phone_normalized = $1
        `,
        [phoneNormalized]
      );

      await client.query(
        `
          DELETE FROM orders
          WHERE phone_normalized = $1
             OR phone = $2
             OR customer_id IN (
               SELECT id
               FROM customers
               WHERE phone_normalized = $1
                  OR phone = $2
             )
        `,
        [phoneNormalized, phone]
      );

      await client.query(
        `
          DELETE FROM telegram_pending_links
          WHERE phone_normalized = $1
        `,
        [phoneNormalized]
      );

      await client.query(
        `
          DELETE FROM customers
          WHERE phone_normalized = $1
             OR phone = $2
        `,
        [phoneNormalized, phone]
      );

      await client.query("COMMIT");

      return res.json({
        success: true,
        message: "Тестового користувача повністю скинуто",
        customer,
        phoneNormalized,
      });
    } catch (dbError) {
      await client.query("ROLLBACK");
      throw dbError;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("RESET TEST USER ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Помилка скидання тестових даних",
    });
  }
});

router.post("/checkout-drafts", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const {
      name,
      phone,
      address,
      entrance,
      comment,
      checkoutMode,
      needExactTime,
      exactTime,
      items = [],
      regularSticksCount = 0,
      trainingSticksCount = 0,
      soySauceCount = 0,
      gingerCount = 0,
      wasabiCount = 0,
      paymentMethod = "cash",
    } = req.body || {};

    const draft = await createCheckoutDraft(pool, {
      name,
      phone,
      address,
      entrance,
      comment,
      checkoutMode,
      needExactTime: needExactTime === true,
      exactTime,
      items,
      regularSticksCount,
      trainingSticksCount,
      soySauceCount,
      gingerCount,
      wasabiCount,
      paymentMethod,
    });

    return res.json({
      success: true,
      token: draft.token,
      draft: draft.payload,
      expiresAt: draft.expires_at,
    });
  } catch (error) {
    console.error("CREATE CHECKOUT DRAFT ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося створити чернетку checkout",
      error: error?.message || "Unknown error",
    });
  }
});

router.get("/checkout-drafts/:token", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const { token } = req.params;

    if (!token) {
      return res.status(400).json({
        success: false,
        message: "Не вказано token",
      });
    }

    const draft = await getCheckoutDraftByToken(pool, token);

    return res.json({
      success: true,
      found: Boolean(draft),
      draft: draft?.payload || null,
    });
  } catch (error) {
    console.error("GET CHECKOUT DRAFT ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати чернетку checkout",
      error: error?.message || "Unknown error",
    });
  }
});

router.delete("/checkout-drafts/:token", async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const { token } = req.params;

    if (!token) {
      return res.status(400).json({
        success: false,
        message: "Не вказано token",
      });
    }

    await deleteCheckoutDraftByToken(pool, token);

    return res.json({
      success: true,
    });
  } catch (error) {
    console.error("DELETE CHECKOUT DRAFT ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося видалити чернетку checkout",
      error: error?.message || "Unknown error",
    });
  }
});

router.get("/telegram/pending/:telegramUserId", requireTelegramBot, async (req, res) => {
  try {
    const { telegramUserId } = req.params;

    if (!telegramUserId) {
      return res.status(400).json({
        success: false,
        message: "Потрібен telegramUserId",
      });
    }

    const result = await pool.query(
      `
      SELECT *
      FROM telegram_pending_links
      WHERE telegram_user_id = $1
      ORDER BY updated_at DESC
      LIMIT 1
      `,
      [String(telegramUserId)]
    );

    return res.json({
      success: true,
      pendingLink: result.rows[0] || null,
    });
  } catch (error) {
    console.error("CRM TELEGRAM PENDING LOOKUP ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати pending link",
    });
  }
});

function normalizeBool(value) {
  return String(value || "").toLowerCase() === "true";
}

function buildAnalyticsFilters(query, { includeInternalDefault = false } = {}) {
  const values = [];
  const where = [];

  const includeInternal =
    query.includeInternal !== undefined
      ? normalizeBool(query.includeInternal)
      : includeInternalDefault;

  if (!includeInternal) {
    where.push(`is_internal = FALSE`);
  }

  if (query.date_from) {
    values.push(query.date_from);
    where.push(`created_at >= $${values.length}::timestamp`);
  }

  if (query.date_to) {
    values.push(query.date_to);
    where.push(`created_at <= $${values.length}::timestamp`);
  }

  if (query.source) {
    values.push(query.source);
    where.push(`source = $${values.length}`);
  }

  if (query.campaign) {
    values.push(query.campaign);
    where.push(`campaign = $${values.length}`);
  }

  if (query.device) {
    values.push(query.device);
    where.push(`device_type = $${values.length}`);
  }

  if (query.event_type) {
    values.push(query.event_type);
    where.push(`event_name = $${values.length}`);
  }

  if (normalizeBool(query.only_orders)) {
    where.push(`order_id IS NOT NULL OR event_name = 'order_created'`);
  }

  if (normalizeBool(query.only_add_to_cart)) {
    where.push(`event_name = 'add_to_cart'`);
  }

  if (normalizeBool(query.only_checkout)) {
    where.push(`event_name = 'checkout_view'`);
  }

  return {
    whereClause: where.length ? where.join(" AND ") : "1=1",
    values,
  };
}


router.post("/track", async (req, res) => {
  try {
    const {
  visitorId,
  sessionId,
  eventName,
  path = "",
  pageUrl = "",
  referrer = "",
  landingPage = "",
  source = "",
  campaign = "",
  gclid = "",
  utmSource = "",
  utmCampaign = "",
  orderId = null,
  metadata = {},
  isTest = false,
} = req.body || {};

    if (!visitorId || !sessionId || !eventName) {
      return res.status(400).json({
        success: false,
        message: "visitorId, sessionId і eventName обов'язкові",
      });
    }

    const userAgent = req.get("user-agent") || "";
    const ua = userAgent.toLowerCase();

    let deviceType = "desktop";

    if (/ipad|tablet/.test(ua)) {
      deviceType = "tablet";
    } else if (/iphone|ipod|android.*mobile|windows phone|mobile/.test(ua)) {
      deviceType = "mobile";
    } else if (/android/.test(ua)) {
      deviceType = "tablet";
    }

    const internalCheck = await pool.query(
      `
      SELECT 1
      FROM internal_visitors
      WHERE visitor_id = $1
      LIMIT 1
      `,
      [visitorId]
    );

    const isInternal = internalCheck.rows.length > 0;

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
      $1, $2, $3, $4, $5, $6, $7, $8, $9,
      $10, $11, $12, $13, $14, $15,
      $16::jsonb, $17, $18
    )
  `,
  [
    visitorId,
    sessionId,
    eventName,
    path,
    pageUrl,
    referrer,
    userAgent,
    deviceType,
    orderId,
    landingPage,
    source,
    campaign,
    gclid,
    utmSource,
    utmCampaign,
    JSON.stringify(metadata || {}),
    isInternal,
    isTest === true,
  ]
);

    return res.json({ success: true });
  } catch (error) {
    console.error("TRACK EVENT ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося зберегти подію",
    });
  }
});

router.post("/track/mark-internal", requireAdminAuth, async (req, res) => {
  try {
    const { visitorId, label = "" } = req.body || {};

    if (!visitorId) {
      return res.status(400).json({
        success: false,
        message: "visitorId обов'язковий",
      });
    }

    await pool.query(
      `
        INSERT INTO internal_visitors (visitor_id, label)
        VALUES ($1, $2)
        ON CONFLICT (visitor_id)
        DO UPDATE SET label = EXCLUDED.label
      `,
      [visitorId, label]
    );

    await pool.query(
      `
        UPDATE site_events
        SET is_internal = TRUE
        WHERE visitor_id = $1
      `,
      [visitorId]
    );

    return res.json({ success: true });
  } catch (error) {
    console.error("MARK INTERNAL VISITOR ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося позначити пристрій як внутрішній",
    });
  }
});

router.get("/analytics/funnel", requireAdminAuth, async (req, res) => {
  try {
    const { whereClause, values } = buildAnalyticsFilters(req.query);

    const result = await pool.query(
      `
        SELECT
          COUNT(DISTINCT visitor_id) FILTER (
            WHERE event_name = 'page_view'
          ) AS visits,

          COUNT(DISTINCT visitor_id) FILTER (
            WHERE event_name = 'product_view'
          ) AS product_view,

          COUNT(DISTINCT visitor_id) FILTER (
            WHERE event_name = 'add_to_cart'
          ) AS add_to_cart,

          COUNT(DISTINCT visitor_id) FILTER (
            WHERE event_name = 'checkout_view'
          ) AS checkout_view,

          COUNT(*) FILTER (
            WHERE event_name = 'order_created'
          ) AS order_created
        FROM site_events
        WHERE ${whereClause}
      `,
      values
    );

    const row = result.rows[0] || {};

    const visits = Number(row.visits || 0);
    const productView = Number(row.product_view || 0);
    const addToCart = Number(row.add_to_cart || 0);
    const checkoutView = Number(row.checkout_view || 0);
    const orderCreated = Number(row.order_created || 0);

    const cr =
      visits > 0 ? Number(((orderCreated / visits) * 100).toFixed(2)) : 0;

    return res.json({
      success: true,
      funnel: {
        visits,
        product_view: productView,
        add_to_cart: addToCart,
        checkout_view: checkoutView,
        order_created: orderCreated,
        cr,
      },
    });
  } catch (error) {
    console.error("ANALYTICS FUNNEL ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати воронку аналітики.",
    });
  }
});

router.get("/analytics/events", requireAdminAuth, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit || 100), 500);
    const offset = Math.max(Number(req.query.offset || 0), 0);
    const groupBy = String(req.query.group_by || "none").trim(); // none | visitor | session

    const { whereClause, values } = buildAnalyticsFilters(req.query);

    const orderField =
      groupBy === "session"
        ? "session_id"
        : groupBy === "visitor"
        ? "visitor_id"
        : null;

    if (!orderField) {
      const result = await pool.query(
        `
          SELECT
            id,
            visitor_id,
            session_id,
            event_name AS event_type,
            path,
            page_url,
            landing_page,
            source,
            campaign,
            gclid,
            utm_source,
            utm_campaign,
            referrer,
            device_type,
            order_id,
            metadata,
            is_internal,
            is_test,
            created_at,
            LEAD(event_name) OVER (
              PARTITION BY session_id
              ORDER BY created_at ASC, id ASC
            ) AS next_event
          FROM site_events
          WHERE ${whereClause}
          ORDER BY created_at DESC, id DESC
          LIMIT $${values.length + 1}
          OFFSET $${values.length + 2}
        `,
        [...values, limit, offset]
      );

      return res.json({
        success: true,
        group_by: "none",
        events: result.rows,
      });
    }

    const result = await pool.query(
      `
        SELECT
          id,
          visitor_id,
          session_id,
          event_name AS event_type,
          path,
          page_url,
          landing_page,
          source,
          campaign,
          gclid,
          utm_source,
          utm_campaign,
          referrer,
          device_type,
          order_id,
          metadata,
          is_internal,
          is_test,
          created_at,
          LEAD(event_name) OVER (
            PARTITION BY ${orderField}
            ORDER BY created_at ASC, id ASC
          ) AS next_event
        FROM site_events
        WHERE ${whereClause}
        ORDER BY ${orderField} ASC, created_at ASC, id ASC
        LIMIT $${values.length + 1}
        OFFSET $${values.length + 2}
      `,
      [...values, limit, offset]
    );

    const groupsMap = new Map();

    for (const row of result.rows) {
      const key = groupBy === "visitor" ? row.visitor_id : row.session_id;

      if (!groupsMap.has(key)) {
        groupsMap.set(key, {
          key,
          visitor_id: row.visitor_id,
          session_id: row.session_id,
          source: row.source || "",
          campaign: row.campaign || "",
          landing_page: row.landing_page || "",
          device_type: row.device_type || "",
          order_id: row.order_id || null,
          events: [],
        });
      }

      const group = groupsMap.get(key);

      if (!group.order_id && row.order_id) {
        group.order_id = row.order_id;
      }

      group.events.push(row);
    }

    return res.json({
      success: true,
      group_by: groupBy,
      groups: Array.from(groupsMap.values()),
    });
  } catch (error) {
    console.error("ANALYTICS EVENTS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати події аналітики.",
    });
  }
});

router.post("/analytics/clear", requireAdminAuth, async (req, res) => {
  try {
    await pool.query(`
      TRUNCATE TABLE site_events, internal_visitors RESTART IDENTITY;
    `);

    return res.json({
      success: true,
      message: "Аналітику очищено",
    });
  } catch (error) {
    console.error("ANALYTICS CLEAR ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося очистити аналітику",
    });
  }
});

router.get("/analytics/reports/sources", requireAdminAuth, async (req, res) => {
  try {
    const { whereClause, values } = buildAnalyticsFilters(req.query);

    const result = await pool.query(
      `
        SELECT
          COALESCE(NULLIF(source, ''), 'direct') AS source,
          COUNT(*) FILTER (WHERE event_name = 'page_view') AS visits,
          COUNT(*) FILTER (WHERE event_name = 'product_view') AS product_view,
          COUNT(*) FILTER (WHERE event_name = 'add_to_cart') AS add_to_cart,
          COUNT(*) FILTER (WHERE event_name = 'checkout_view') AS checkout_view,
          COUNT(*) FILTER (WHERE event_name = 'order_created') AS order_created,
          COUNT(DISTINCT visitor_id) AS unique_visitors
        FROM site_events
        WHERE ${whereClause}
        GROUP BY COALESCE(NULLIF(source, ''), 'direct')
        ORDER BY order_created DESC, visits DESC
      `,
      values
    );

    return res.json({
      success: true,
      rows: result.rows,
    });
  } catch (error) {
    console.error("REPORT SOURCES ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати звіт по джерелах.",
    });
  }
});

router.get("/analytics/reports/campaigns", requireAdminAuth, async (req, res) => {
  try {
    const { whereClause, values } = buildAnalyticsFilters(req.query);

    const result = await pool.query(
      `
        SELECT
          COALESCE(NULLIF(campaign, ''), '(none)') AS campaign,
          COALESCE(NULLIF(source, ''), 'direct') AS source,
          COUNT(*) FILTER (WHERE event_name = 'page_view') AS visits,
          COUNT(*) FILTER (WHERE event_name = 'add_to_cart') AS add_to_cart,
          COUNT(*) FILTER (WHERE event_name = 'checkout_view') AS checkout_view,
          COUNT(*) FILTER (WHERE event_name = 'order_created') AS order_created,
          COUNT(DISTINCT visitor_id) AS unique_visitors
        FROM site_events
        WHERE ${whereClause}
        GROUP BY
          COALESCE(NULLIF(campaign, ''), '(none)'),
          COALESCE(NULLIF(source, ''), 'direct')
        ORDER BY order_created DESC, visits DESC
      `,
      values
    );

    return res.json({
      success: true,
      rows: result.rows,
    });
  } catch (error) {
    console.error("REPORT CAMPAIGNS ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати звіт по кампаніях.",
    });
  }
});

router.get("/analytics/reports/landing-pages", requireAdminAuth, async (req, res) => {
  try {
    const { whereClause, values } = buildAnalyticsFilters(req.query);

    const result = await pool.query(
      `
        SELECT
          COALESCE(NULLIF(landing_page, ''), '/') AS landing_page,
          COUNT(*) FILTER (WHERE event_name = 'page_view') AS visits,
          COUNT(*) FILTER (WHERE event_name = 'product_view') AS product_view,
          COUNT(*) FILTER (WHERE event_name = 'add_to_cart') AS add_to_cart,
          COUNT(*) FILTER (WHERE event_name = 'checkout_view') AS checkout_view,
          COUNT(*) FILTER (WHERE event_name = 'order_created') AS order_created,
          COUNT(DISTINCT visitor_id) AS unique_visitors
        FROM site_events
        WHERE ${whereClause}
        GROUP BY COALESCE(NULLIF(landing_page, ''), '/')
        ORDER BY order_created DESC, visits DESC
      `,
      values
    );

    return res.json({
      success: true,
      rows: result.rows,
    });
  } catch (error) {
    console.error("REPORT LANDING PAGES ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Не вдалося отримати звіт по landing pages.",
    });
  }
});

export default router;
