import { API_BASE_URL } from "./productsApi";

const pendingCheckoutKey = "kara_checkout_attempt_v1";
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
let pending;

function attempt(orderData) {
  if (pending) return pending;
  let id;
  // Keep only the opaque attempt ID across reloads. Personal data stays in memory.
  try { id = sessionStorage.getItem(pendingCheckoutKey); } catch { /* Storage is optional. */ }
  if (!uuid.test(id || "")) id = crypto.randomUUID();
  pending = { id, body: JSON.stringify({ ...orderData, checkoutId: id }) };
  try { sessionStorage.setItem(pendingCheckoutKey, id); } catch { /* Retain the attempt in this tab. */ }
  return pending;
}

function settle(id) {
  if (pending?.id === id) pending = null;
  try { if (sessionStorage.getItem(pendingCheckoutKey) === id) sessionStorage.removeItem(pendingCheckoutKey); }
  catch { /* The outcome has already been verified. */ }
}

export async function createOrder(orderData) {
  const { id, body } = attempt(orderData);
  const response = await fetch(`${API_BASE_URL}/order`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  });
  if (!(response.headers.get("content-type") || "").includes("application/json"))
    throw new Error("Сайт не підтвердив замовлення. Повторіть надсилання в цій вкладці.");
  const data = await response.json();
  const validId = Number.isSafeInteger(data.orderId) && data.orderId > 0;
  if (validId && (response.ok && data.success === true || response.status === 409 && data.alreadyAccepted === true)) {
    settle(id);
    return { ...data, success: true };
  }
  if (response.status >= 400 && response.status < 500 && data.retryNew === true) settle(id);
  const error = new Error(data.message || "Сайт не підтвердив замовлення. Повторіть надсилання в цій вкладці.");
  if (data.code === 'POWER_MENU_UNAVAILABLE') {
    error.code = data.code;
    error.suggestedAt = data.suggestedAt;
  }
  throw error;
}
