import express from "express";
import jwt from "jsonwebtoken";
import { createHash, timingSafeEqual } from "node:crypto";
import requireAdminAuth from "../middleware/requireAdminAuth.js";

const router = express.Router();
const digest = value => createHash("sha256").update(value).digest();

router.post("/login", (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const { login, password } = req.body || {};

    if (typeof login !== "string" || !login || typeof password !== "string" || !password) {
      return res.status(400).json({ message: "Введи логін і пароль" });
    }

    const validLogin = process.env.ADMIN_LOGIN;
    const validPassword = process.env.ADMIN_PASSWORD;
    const jwtSecret = process.env.JWT_SECRET;

    if (!validLogin || !validPassword || !jwtSecret) {
      return res.status(503).json({ message: "Вхід тимчасово недоступний" });
    }

    const loginMatches = timingSafeEqual(digest(login), digest(validLogin));
    const passwordMatches = timingSafeEqual(digest(password), digest(validPassword));
    if (!loginMatches || !passwordMatches) {
      return res.status(401).json({ message: "Невірний логін або пароль" });
    }

    const token = jwt.sign(
      { role: "admin", login },
      jwtSecret,
      { algorithm: "HS256", expiresIn: "7d" }
    );

    return res.json({
      success: true,
      token,
      admin: {
        login,
        role: "admin",
      },
    });
  } catch (error) {
    return res.status(500).json({
      message: "Помилка входу",
    });
  }
});

router.get("/me", requireAdminAuth, (req, res) => {
  return res.json({ success: true });
});

router.get("/ping", (req, res) => {
  res.json({ ok: true, route: "admin-auth" });
});

export default router;
