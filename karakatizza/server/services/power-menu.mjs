const minute = 60_000;
const day = 86_400_000;
const zone = 'Europe/Kyiv';
const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export const defaults = {
  enabled: false, observe: false, group: '4.1', mode: 'AUTO', manualUntil: null,
  bufferMinutes: 0, prepMinutes: 20, deliveryMinutes: 0,
  restrictedCategories: ['sushi_burger'], restrictedRollTypes: ['fried'],
  restrictedProducts: ['30eed60f-998d-48de-b46f-3551b73fbc7e', 'ced3ed83-1570-4df5-81af-ee8659081a92'],
  setComponents: {}
};

export function localTime(value) {
  const parts = Object.fromEntries(formatter.formatToParts(value).map(p => [p.type, p.value]));
  return { date: parts.year + '-' + parts.month + '-' + parts.day, time: parts.hour + ':' + parts.minute };
}

function nextDate(date) {
  return new Date(Date.parse(date + 'T00:00:00Z') + day).toISOString().slice(0, 10);
}

export function localInstant(date, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return NaN;
  const target = Date.parse(date + 'T' + time + ':00Z');
  if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 10) !== date) return NaN;
  // Kyiv wall time can be ambiguous at the autumn change. Do not guess.
  const matches = [];
  for (const offset of [120, 180]) {
    const candidate = target - offset * minute;
    const actual = localTime(candidate);
    if (actual.date === date && actual.time === time) matches.push(candidate);
  }
  return matches.length === 1 ? matches[0] : NaN;
}

function merge(intervals) {
  const result = [];
  for (const interval of intervals.slice().sort((a, b) => a.start - b.start)) {
    const last = result.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else result.push({ ...interval });
  }
  return result;
}

export function parseSchedule(active, slots, queues, group) {
  const queue = queues.find(q => q.name === group && !q.deleted && Number(q.type_id) === 3);
  if (!queue || !Array.isArray(active) || !active.length || !Array.isArray(slots) || slots.length !== 48) throw Error('schedule-format');
  const coverage = [], red = [], dates = new Set();
  const states = new Set(['OFF', 'SURE_OFF', 'PROBABLY_OFF', 'POSSIBLE_OUTAGE', 'ENABLE']);
  const slotIds = new Set();
  for (const slot of slots) {
    if (slotIds.has(slot.id)) throw Error('schedule-slots');
    slotIds.add(slot.id);
  }
  const ordered = slots.slice().sort((a, b) => a.start.localeCompare(b.start));
  for (let i = 0; i < ordered.length; i++) {
    const expected = n => String(Math.floor(n / 2) % 24).padStart(2, '0') + ':' + (n % 2 ? '30' : '00') + ':00';
    if (ordered[i].start !== expected(i) || ordered[i].end !== expected(i + 1)) throw Error('schedule-slots');
  }
  for (const entry of active) {
    const from = Date.parse(entry.from), to = Date.parse(entry.to);
    const date = localTime(from).date;
    const start = localInstant(date, '00:00'), end = localInstant(nextDate(date), '00:00');
    if (from !== start || ![end - minute, end - 1000, end].includes(to) || !Array.isArray(entry.series) || dates.has(date)) throw Error('schedule-day');
    dates.add(date);
    if (entry.series.some(row => !Number.isInteger(row.outage_queue_id) || !Number.isInteger(row.time_series_id) || typeof row.type !== 'string')) throw Error('schedule-format');
    const rows = entry.series.filter(row => row.outage_queue_id === queue.id);
    for (const row of rows) {
      if (!states.has(row.type) || !slotIds.has(row.time_series_id)) throw Error('schedule-status');
    }
    coverage.push({ start, end });
    for (const slot of ordered) {
      if (!rows.some(row => row.time_series_id === slot.id && ['OFF', 'SURE_OFF'].includes(row.type))) continue;
      const a = localInstant(date, slot.start.slice(0, 5));
      const b = localInstant(slot.end === '00:00:00' ? nextDate(date) : date, slot.end.slice(0, 5));
      if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) throw Error('schedule-time');
      red.push({ start: a, end: b });
    }
  }
  return { group, coverage: merge(coverage), red: merge(red) };
}

function assertSettings(input, products, previous, now) {
  const { enabled, observe, group, mode, bufferMinutes, prepMinutes, deliveryMinutes } = input;
  if (typeof enabled !== 'boolean' || typeof observe !== 'boolean' || !/^[1-6]\.[12]$/.test(group) || !['AUTO', 'FULL', 'LIMITED'].includes(mode)) throw Error('settings');
  const bounded = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (!bounded(bufferMinutes, 0, 120) || !bounded(prepMinutes, 1, 180) || !bounded(deliveryMinutes, 0, 180)) throw Error('minutes');
  const validIds = new Set(products.map(p => String(p.id)));
  const categories = new Set(products.map(p => p.category));
  function selection(values, allowed) {
    if (!Array.isArray(values) || values.length > 1000 || values.some(value => typeof value !== 'string' || !allowed.has(value))) throw Error('selection');
    return [...new Set(values)];
  }
  const restrictedCategories = selection(input.restrictedCategories, categories);
  const restrictedRollTypes = selection(input.restrictedRollTypes, new Set(['cold','fried','baked','rice_free']));
  const restrictedProducts = selection(input.restrictedProducts, validIds);
  const sets = new Set(products.filter(p => p.category === 'sets').map(p => String(p.id)));
  if (!input.setComponents || typeof input.setComponents !== 'object' || Array.isArray(input.setComponents)) throw Error('sets');
  const setComponents = {};
  for (const [id, ids] of Object.entries(input.setComponents)) {
    if (!sets.has(id)) throw Error('set-id');
    setComponents[id] = selection(ids, validIds);
    if (setComponents[id].includes(id)) throw Error('set-cycle');
  }
  let manualUntil = null;
  if (mode !== 'AUTO') {
    if (bounded(input.manualMinutes, 1, 1440)) manualUntil = now + input.manualMinutes * minute;
    else if (mode === previous.mode && previous.manualUntil > now) manualUntil = previous.manualUntil;
    else throw Error('manual-expiry');
  }
  return { enabled, observe, group, mode, manualUntil, bufferMinutes, prepMinutes, deliveryMinutes,
    restrictedCategories, restrictedRollTypes, restrictedProducts, setComponents };
}

export function restrictedIds(settings, products) {
  const ids = new Set(settings.restrictedProducts);
  for (const p of products) if (settings.restrictedCategories.includes(p.category)) ids.add(String(p.id));
  for (const p of products) if (p.category === 'rolls' && settings.restrictedRollTypes.includes(p.roll_type)) ids.add(String(p.id));
  let changed = true;
  while (changed) {
    changed = false;
    for (const [set, components] of Object.entries(settings.setComponents)) {
      if (!ids.has(set) && components.some(id => ids.has(id))) { ids.add(set); changed = true; }
    }
  }
  return ids;
}

export function outageIntervals(settings, schedule, now) {
  let red = schedule?.group === settings.group ? schedule.red.map(i => ({ start: i.start - settings.bufferMinutes * minute, end: i.end })) : [];
  if (settings.manualUntil > now) {
    if (settings.mode === 'LIMITED') red.push({ start: now, end: settings.manualUntil });
    if (settings.mode === 'FULL') red = red.flatMap(i => {
      if (i.end <= now || i.start >= settings.manualUntil) return [i];
      return [i.start < now && { start: i.start, end: now }, i.end > settings.manualUntil && { start: settings.manualUntil, end: i.end }].filter(Boolean);
    });
  }
  return merge(red);
}

export function status(settings, schedule, now) {
  const intervals = outageIntervals(settings, schedule, now);
  const current = intervals.find(i => i.start <= now && now < i.end);
  const next = intervals.find(i => i.start > now);
  const coverage = schedule?.group === settings.group && schedule.coverage.some(i => i.start <= now && now < i.end);
  const recoveryKnown = current && (settings.manualUntil === current.end || schedule?.coverage.some(i => i.start <= current.end && current.end < i.end));
  const manual = settings.manualUntil > now;
  return { mode: current ? 'LIMITED' : 'FULL', intervalId: current ? String(manual && settings.mode === 'LIMITED' ? settings.manualUntil : current.start) : null,
    recoveryAt: recoveryKnown ? current.end : null, nextAt: next?.start ?? null, coverage: Boolean(coverage),
    reason: settings.manualUntil > now ? 'manual' : current ? 'schedule' : coverage ? 'schedule' : 'no-schedule' };
}

export function checkOrder(settings, schedule, products, checkout, now) {
  if (!settings.enabled || settings.observe) return;
  if (checkout.needExactTime === true && checkout.mode !== 'pickup') return;
  const ids = restrictedIds(settings, products);
  const productIds = new Set(products.map(p => String(p.id)));
  const cart = Array.isArray(checkout.items) ? checkout.items : [];
  const appliedGift = checkout.telegramBonusMeta?.applied === true ? checkout.telegramBonusMeta?.giftRollId : null;
  const cartIds = cart.map(item => String(item.isTelegramGift ? appliedGift ?? item.giftRollId ?? '' : item.productId ?? ''));
  if (appliedGift) cartIds.push(String(appliedGift));
  if (!ids.size || !cartIds.some(id => ids.has(id) || !productIds.has(id))) return;
  const prep = settings.prepMinutes * minute;
  const intervals = outageIntervals(settings, schedule, now);
  if (checkout.needExactTime === true) {
    const date = String(checkout.fulfillment?.date || '').trim();
    if (!date) throw new PowerMenuConflict('Оберіть дату самовивозу.');
    const time = String(checkout.fulfillment?.timeText || checkout.exactTime || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    const ready = time ? localInstant(date, time[1].padStart(2, '0') + ':' + time[2]) : NaN;
    if (!Number.isFinite(ready) || ready < now) {
      throw new PowerMenuConflict('Вкажіть коректні дату та час самовивозу у форматі ГГ:ХХ.');
    }
    const preparationStart = settings.mode === 'FULL' && settings.manualUntil > now
      ? Math.max(now, ready - prep) : ready - prep;
    const conflict = intervals.find(interval => interval.start <= ready && interval.end > preparationStart);
    if (!conflict) return;
    let candidate = Math.max(now, preparationStart, conflict.end);
    for (const interval of intervals) {
      if (interval.start <= candidate + prep && interval.end > candidate) candidate = interval.end;
    }
    const recoveryKnown = settings.manualUntil === candidate ||
      schedule?.coverage.some(interval => interval.start <= candidate && candidate < interval.end);
    throw new PowerMenuConflict(
      'На обраний час заплановано відключення електроенергії. Деякі страви з вашого замовлення потребують електроенергії для приготування. Будь ласка, оберіть інший час самовивозу.',
      recoveryKnown ? localTime(candidate + prep) : null
    );
  }
  const travel = checkout.mode === 'pickup' ? 0 : settings.deliveryMinutes * minute;
  let candidate = now;
  for (const interval of intervals) {
    if (interval.start < candidate + prep && interval.end > candidate) candidate = interval.end;
  }
  if (candidate !== now) {
    const recoveryKnown = settings.manualUntil === candidate || schedule?.coverage.some(i => i.start <= candidate && candidate < i.end);
    const suggestedAt = recoveryKnown ? localTime(candidate + prep + travel) : null;
    throw new PowerMenuConflict('Частина страв доступна лише за передзамовленням. Оберіть час після відновлення світла або змініть склад замовлення.', suggestedAt);
  }
}

export class PowerMenuConflict extends Error {
  constructor(message, suggestedAt = null) {
    super(message);
    this.code = 'POWER_MENU_UNAVAILABLE';
    this.suggestedAt = suggestedAt;
  }
}

export const conflictResponse = error => ({ code: error.code, message: error.message, retryNew: true, suggestedAt: error.suggestedAt });

const operator = 'https://off.energy.mk.ua/api/';
async function readJson(url) {
  const response = await fetch(operator + url, { signal: AbortSignal.timeout(6000) });
  if (!response.ok) throw Error('operator-http');
  const raw = await response.text();
  if (raw.length > 2_000_000) throw Error('operator-size');
  return JSON.parse(raw);
}

export function createPowerMenu(pool, fetchJson = readJson, { initialObserve = false, retailCategories = false } = {}) {
  let settings = { ...defaults }, schedule = null, fetchedAt = null, apiStatus = 'idle';
  let ready = false, refreshing = null;
  const visibleCategory = retailCategories
    ? ' AND NOT EXISTS (SELECT 1 FROM karapos_retail_categories c WHERE c.slug=products.category AND (c.archived OR NOT c.is_visible))'
    : '';
  const products = async (db = pool) => (await db.query(`SELECT id, category, roll_type, (is_visible=true${visibleCategory}) AS menu_visible FROM products`)).rows;
  async function refresh() {
    if (!ready || (!settings.enabled && !settings.observe)) return;
    if (refreshing) return refreshing;
    const group = settings.group;
    refreshing = (async () => {
      try {
        const data = await Promise.all(['v2/schedule/active', 'schedule/time-series', 'outage-queue/by-type/3'].map(fetchJson));
        const parsed = parseSchedule(...data, group);
        if (settings.group !== group || (!settings.enabled && !settings.observe)) return;
        const updated = Date.now();
        await pool.query('UPDATE power_menu_state SET schedule=$1, fetched_at=$2, api_status=$3 WHERE id=true', [JSON.stringify(parsed), new Date(updated), 'ok']);
        if (settings.group !== group) return;
        schedule = parsed; fetchedAt = updated; apiStatus = 'ok';
      } catch {
        if (settings.group !== group) return;
        apiStatus = 'degraded';
        await pool.query("UPDATE power_menu_state SET api_status='degraded' WHERE id=true").catch(() => {});
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  return {
    async init() {
      await pool.query('CREATE TABLE IF NOT EXISTS power_menu_state (id boolean PRIMARY KEY CHECK (id), settings jsonb NOT NULL, schedule jsonb, fetched_at timestamptz, api_status text NOT NULL DEFAULT \'idle\')');
      await pool.query('INSERT INTO power_menu_state (id,settings) VALUES (true,$1) ON CONFLICT DO NOTHING', [JSON.stringify({ ...defaults, observe: initialObserve })]);
      const row = (await pool.query('SELECT * FROM power_menu_state WHERE id=true')).rows[0];
      settings = { ...defaults, ...row.settings }; schedule = row.schedule;
      fetchedAt = row.fetched_at ? +new Date(row.fetched_at) : null; apiStatus = row.api_status;
      ready = true;
      void refresh();
      setInterval(refresh, 5 * minute).unref();
    },
    async publicStatus() {
      if (!ready || !settings.enabled || settings.observe) return { enabled: false };
      const current = status(settings, schedule, Date.now());
      return { enabled: true, ...current, restrictedIds: [...restrictedIds(settings, await products())] };
    },
    async adminStatus() {
      if (!ready) throw Error('power-menu-storage');
      const catalog = await products();
      const restricted = restrictedIds(settings, catalog);
      return { settings, ...status(settings, schedule, Date.now()), fetchedAt, apiStatus,
        restrictedIds: catalog.filter(product => product.menu_visible && restricted.has(String(product.id))).map(product => String(product.id)) };
    },
    async update(input) {
      if (!ready) throw Error('power-menu-storage');
      const next = assertSettings(input, await products(), settings, Date.now());
      // Complete a prior refresh before changing the selected group.
      if (refreshing) await refreshing;
      const groupChanged = next.group !== settings.group;
      await pool.query('UPDATE power_menu_state SET settings=$1, schedule=CASE WHEN $2 THEN NULL ELSE schedule END, fetched_at=CASE WHEN $2 THEN NULL ELSE fetched_at END, api_status=CASE WHEN $2 THEN \'idle\' ELSE api_status END WHERE id=true', [JSON.stringify(next),groupChanged]);
      if (groupChanged) { schedule = null; fetchedAt = null; apiStatus = 'idle'; }
      settings = next;
      void refresh();
    },
    async disable() {
      if (!ready) throw Error('power-menu-storage');
      await pool.query("UPDATE power_menu_state SET settings=jsonb_set(settings,'{enabled}','false'::jsonb) WHERE id=true");
      settings = { ...settings, enabled: false };
    },
    async check(db, checkout) {
      if (!ready || !settings.enabled || settings.observe) return;
      if (checkout.needExactTime === true && checkout.mode !== 'pickup') return;
      const actual = settings;
      checkOrder(actual, schedule, await products(db), checkout, Date.now());
    }
  };
}
