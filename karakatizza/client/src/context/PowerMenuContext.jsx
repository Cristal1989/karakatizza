import { createContext, useContext, useEffect, useState } from 'react';
import { API_BASE_URL } from '../api/productsApi';

const PowerMenuContext = createContext({ enabled: false });

export function PowerMenuProvider({ children }) {
  const [state, setState] = useState({ enabled: false });
  useEffect(() => {
    let stopped = false, timer;
    const controller = new AbortController();
    async function refresh() {
      let delay = 60_000;
      try {
        const response = await fetch(API_BASE_URL + '/power-menu', { cache: 'no-store', signal: controller.signal });
        const result = response.ok ? await response.json() : { enabled: false };
        if (!stopped) setState(result);
        const boundary = [result.nextAt, result.recoveryAt].filter(value => value > Date.now()).sort((a, b) => a - b)[0];
        if (boundary) delay = Math.min(delay, Math.max(1000, boundary - Date.now() + 250));
      } catch {
        if (!stopped) setState({ enabled: false });
      } finally {
        if (!stopped) timer = setTimeout(refresh, delay);
      }
    }
    refresh();
    return () => { stopped = true; clearTimeout(timer); controller.abort(); };
  }, []);
  return <PowerMenuContext.Provider value={state}>{children}</PowerMenuContext.Provider>;
}

export const usePowerMenu = () => useContext(PowerMenuContext);
export const isRestricted = (state, id) => state.enabled && state.mode === 'LIMITED' && state.restrictedIds?.includes(String(id));
export const formatPowerTime = value => new Intl.DateTimeFormat('uk-UA', {
  timeZone: 'Europe/Kyiv', dateStyle: 'short', timeStyle: 'short'
}).format(value);
