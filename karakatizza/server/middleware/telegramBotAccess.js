import { randomBytes, timingSafeEqual } from "node:crypto";

// The bot and its CRM routes run in the same process. This credential only
// lives in memory and is accepted for the small set of routes marked below.
const credential = Buffer.from(randomBytes(32).toString("base64url"));
const loopbackAddresses = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function requireTelegramBot(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  const authorization = req.get("Authorization") || "";
  const supplied = Buffer.from(authorization.slice(7));
  if (!authorization.startsWith("Bearer ") || !loopbackAddresses.has(req.socket.remoteAddress) ||
      supplied.length !== credential.length ||
      !timingSafeEqual(supplied, credential)) {
    return res.status(401).json({ message: "Потрібна авторизація Telegram" });
  }
  next();
}

export function fetchBotCrm(path, options = {}) {
  return fetch(`http://127.0.0.1:${process.env.PORT || 5000}/api/crm${path}`, {
    signal: AbortSignal.timeout(8_000),
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${credential.toString()}` },
    redirect: "error",
  });
}
