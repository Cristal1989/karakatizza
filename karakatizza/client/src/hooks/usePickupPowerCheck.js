import { useEffect, useRef, useState } from 'react';
import { usePowerMenu } from '../context/PowerMenuContext';
import { API_BASE_URL } from '../api/productsApi';

export function usePickupPowerCheck({ checkoutMode, needExactTime, date, time, items, giftId }) {
  const powerMenu = usePowerMenu();
  const [result, setResult] = useState(null);
  const requestRef = useRef(null);
  const productIds = [...new Set([...items.map(item => String(item.id)), ...(giftId ? [String(giftId)] : [])])].sort();
  const active = powerMenu.enabled && checkoutMode === 'pickup' && needExactTime &&
    productIds.some(id => powerMenu.restrictedIds?.includes(id));
  const match = String(time || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  const inputMessage = !active ? '' : !date ? 'Оберіть дату самовивозу.' :
    !match || Number(match[1]) > 23 || Number(match[2]) > 59 ? 'Вкажіть коректний час самовивозу у форматі ГГ:ХХ.' : '';
  const key = active && !inputMessage ? JSON.stringify({
    productIds, date, time: String(time).trim(), quantities: items.map(item => [String(item.id), item.quantity])
  }) : null;

  useEffect(() => {
    if (!key) { setResult(null); return; }
    const controller = new AbortController();
    requestRef.current = { key, controller };
    const { productIds, date, time } = JSON.parse(key);
    setResult(previous => ({ key, pending: true, conflict: previous?.key === key ? previous.conflict : null }));
    async function check() {
      try {
        const response = await fetch(API_BASE_URL + '/power-menu/check-pickup', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ productIds, date, time }), signal: controller.signal
        });
        const reply = await response.json();
        if (controller.signal.aborted) return;
        if (response.status === 409 && reply.code === 'POWER_MENU_UNAVAILABLE') {
          setResult({ key, pending: false, conflict: { message: reply.message, suggestedAt: reply.suggestedAt } });
        } else if (response.ok && reply.allowed === true) {
          setResult({ key, pending: false, conflict: null });
        } else throw Error('pickup-check-unavailable');
      } catch {
        if (!controller.signal.aborted) {
          setResult(previous => ({ key, pending: false, conflict: previous?.key === key ? previous.conflict : null, unavailable: true }));
        }
      }
    }
    check();
    return () => controller.abort();
  }, [key, powerMenu]);

  const current = key && result?.key === key ? result : null;
  const pending = Boolean(key && (!current || current.pending));
  return {
    active,
    blocked: Boolean(active && (inputMessage || pending || current?.conflict)),
    confirmed: Boolean(current && !pending && !current.conflict && !current.unavailable),
    pending,
    message: inputMessage || current?.conflict?.message ||
      (current?.unavailable ? 'Перевірка часу тимчасово недоступна. Час буде перевірено під час підтвердження.' : ''),
    suggestedAt: current?.conflict?.suggestedAt ?? null,
    reject(error) {
      if (key && requestRef.current?.key === key) {
        requestRef.current.controller.abort();
        setResult(previous => previous?.key === key
          ? { key, pending: false, conflict: { message: error.message, suggestedAt: error.suggestedAt } }
          : previous);
      }
    }
  };
}
