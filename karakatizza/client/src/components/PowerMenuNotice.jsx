import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { formatPowerTime, isRestricted, usePowerMenu } from '../context/PowerMenuContext';

const noticeStyle = { background: '#fff1d9', color: '#584027', padding: '9px 14px', lineHeight: 1.4, fontSize: 13 };
let lastShown = null;

export function PowerMenuBanner() {
  const state = usePowerMenu();
  const { pathname } = useLocation();
  const customer = !pathname.startsWith('/admin');
  const limited = customer && state.enabled && state.mode === 'LIMITED';
  const [toast, setToast] = useState(false);
  useEffect(() => {
    if (!limited || !state.intervalId) { setToast(false); return; }
    const key = state.intervalId;
    let seen = lastShown === key;
    try { seen ||= sessionStorage.getItem('power-menu-notice') === key; } catch { /* Optional storage. */ }
    if (seen) return;
    lastShown = key;
    try { sessionStorage.setItem('power-menu-notice', key); } catch { /* In-memory fallback. */ }
    setToast(true);
    const timer = setTimeout(() => setToast(false), 9000);
    return () => clearTimeout(timer);
  }, [limited, state.intervalId]);
  if (!limited) return null;
  const detail = <>Частина страв доступна лише за передзамовленням.
    {state.recoveryAt && <> Очікуємо світло: {formatPowerTime(state.recoveryAt)}.</>}</>;
  return <>
    <div style={{ ...noticeStyle, textAlign: 'center' }}><strong>Працюємо навіть без світла ❤️</strong> {detail}</div>
    {toast && <aside role="status" style={{ ...noticeStyle, position: 'fixed', bottom: 85, right: 12, left: 'auto', width: 'min(340px, calc(100% - 24px))', zIndex: 1100, borderRadius: 12, boxShadow: '0 3px 16px #0003' }}>
      <button type="button" aria-label="Закрити" style={{ float: 'right', border: 0, background: 'transparent', cursor: 'pointer', fontSize: 20 }} onClick={() => setToast(false)}>×</button>
      <strong>Працюємо навіть без світла ❤️</strong><br />{detail}
    </aside>}
  </>;
}

export function PowerMenuCartNotice({ items, giftId }) {
  const state = usePowerMenu();
  if (!items.some(item => isRestricted(state, item.id)) && !isRestricted(state, giftId)) return null;
  return <div role="status" style={{ ...noticeStyle, borderRadius: 8, margin: '8px 0' }}>
    У кошику є страви за передзамовленням. Вкажіть бажану дату й час після відновлення світла під час оформлення.
  </div>;
}
