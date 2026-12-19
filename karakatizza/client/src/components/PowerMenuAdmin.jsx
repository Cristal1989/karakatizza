import { useEffect, useState } from 'react';
import { adminFetch } from '../api/auth';
import { API_BASE_URL } from '../api/productsApi';
import { formatPowerTime } from '../context/PowerMenuContext';

const endpoint = API_BASE_URL + '/power-menu/admin';
const fieldStyle = { padding: 7, border: '1px solid #ccc', borderRadius: 6, width: '100%', boxSizing: 'border-box' };
const categoriesLabel = { sushi_burger: 'Суші-бургери', rolls: 'Роли', sets: 'Сети', snacks: 'Закуски', extras: 'Додатки' };
const rollTypes = { cold: 'Холодні', fried: 'Смажені', baked: 'Запечені', rice_free: 'Без рису' };

export default function PowerMenuAdmin({ products }) {
  const [snapshot, setSnapshot] = useState(null);
  const [settings, setSettings] = useState(null);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [setId, setSetId] = useState('');
  const [manualMinutes, setManualMinutes] = useState('');
  async function load(initialize = false) {
    try {
      const response = await adminFetch(endpoint);
      if (!response.ok) throw Error('Не вдалося отримати стан');
      const data = await response.json();
      setSnapshot(data);
      if (initialize) setSettings(data.settings);
    } catch (error) { setMessage(error.message); }
  }
  useEffect(() => {
    load(true);
    const timer = setInterval(() => load(), 30_000);
    return () => clearInterval(timer);
  }, []);
  async function save() {
    setSaving(true); setMessage('');
    try {
      const response = await adminFetch(endpoint, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...settings, manualMinutes: manualMinutes ? Number(manualMinutes) : null })
      });
      const data = await response.json();
      if (!response.ok) throw Error(data.message);
      setSnapshot(data); setSettings(data.settings); setManualMinutes(''); setMessage('Налаштування збережено');
    } catch (error) { setMessage(error.message); }
    finally { setSaving(false); }
  }
  async function disable() {
    setSaving(true); setMessage('');
    try {
      const response = await adminFetch(endpoint + '/disable', { method: 'POST' });
      if (!response.ok) throw Error('Не вдалося вимкнути обмеження');
      await load(true);
      setMessage('Обмеження вимкнено');
    } catch (error) { setMessage(error.message); }
    finally { setSaving(false); }
  }
  const update = (key, value) => setSettings(previous => ({ ...previous, [key]: value }));
  const toggle = (values, value) => values.includes(value) ? values.filter(v => v !== value) : [...values, value];
  const ordered = [...products].sort((a, b) => a.name.localeCompare(b.name, 'uk'));
  const categories = [...new Set(ordered.map(p => p.category).filter(Boolean))].sort();
  const selectedProducts = ordered.filter(p => settings?.restrictedProducts.includes(String(p.id)));
  const filtered = ordered.filter(p => p.name.toLowerCase().includes(search.toLowerCase()));
  const time = value => value ? formatPowerTime(value) : '—';
  return <section style={{ background: '#fff', border: '1px solid #e0e0e0', borderRadius: 12, padding: 20 }}>
    <h2>Робота без світла</h2>
    {!settings ? <p>{message || 'Завантаження налаштувань…'} <button type="button" onClick={() => load(true)}>Оновити</button></p> : <>
      <div style={{ display: 'grid', gap: 9, fontSize: 14, marginBottom: 18 }}>
        <strong>Режим за розкладом і ручними налаштуваннями: {snapshot.mode === 'LIMITED' ? 'Обмежене меню' : 'Повне меню'}</strong>
        <span>Стан для покупців: {snapshot.settings.enabled && !snapshot.settings.observe ? 'Увімкнено' : snapshot.settings.observe ? 'Спостереження' : 'Вимкнено'}</span>
        <span>API: {({ ok: 'Працює', degraded: 'Помилка, використовується останній достовірний графік', idle: 'Очікування' })[snapshot.apiStatus] || snapshot.apiStatus}
          {' · '}{snapshot.coverage ? 'Є підтверджений графік' : 'Немає графіка на поточний час'}</span>
        <span>Причина: {({ manual: 'Ручне керування', schedule: 'Графік', 'no-schedule': 'Немає достовірного графіка' })[snapshot.reason]}</span>
        <span>Останнє успішне оновлення: {time(snapshot.fetchedAt)}</span>
        <span>Найближче обмеження: {time(snapshot.nextAt)} · Відновлення: {time(snapshot.recoveryAt)}</span>
        <span>Обмежених товарів за налаштуваннями: {snapshot.restrictedIds.length}</span>
      </div>
      <div style={{ display: 'grid', gap: 12 }}>
        <label><input type="checkbox" checked={settings.enabled} onChange={e => update('enabled', e.target.checked)} /> Застосовувати обмеження для покупців</label>
        <label><input type="checkbox" checked={settings.observe} onChange={e => update('observe', e.target.checked)} /> Режим спостереження (без змін для покупців)</label>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 10 }}>
          <label>Група<select style={fieldStyle} value={settings.group} onChange={e => update('group', e.target.value)}>
            {Array.from({ length: 6 }, (_, i) => i + 1).flatMap(n => [1, 2].map(m => <option key={n+'.'+m}>{n+'.'+m}</option>))}
          </select></label>
          <label>Режим<select style={fieldStyle} value={settings.mode} onChange={e => update('mode', e.target.value)}>
            <option value="AUTO">AUTO — за графіком</option><option value="FULL">FULL — повне</option><option value="LIMITED">LIMITED — обмежене</option>
          </select></label>
          {settings.mode !== 'AUTO' && <label>Ручний режим (хв)<input type="number" min="1" max="1440" style={fieldStyle} value={manualMinutes} onChange={e => setManualMinutes(e.target.value)} /><small>Діє до {time(settings.manualUntil)}</small></label>}
          {[['bufferMinutes','Буфер до вимкнення (хв)'],['prepMinutes','Приготування (хв)'],['deliveryMinutes','Доставка (хв)']].map(([key,label]) =>
            <label key={key}>{label}<input type="number" min={key === 'prepMinutes' ? 1 : 0} max={key === 'bufferMinutes' ? 120 : 180} style={fieldStyle} value={settings[key]} onChange={e => update(key, Number(e.target.value))} /></label>)}
        </div>
        <b>Обмежені категорії</b>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>{categories.map(category =>
          <label key={category}><input type="checkbox" checked={settings.restrictedCategories.includes(category)} onChange={() => update('restrictedCategories', toggle(settings.restrictedCategories, category))} /> {categoriesLabel[category] || category}</label>)}</div>
        <b>Обмежені типи ролів</b>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>{Object.entries(rollTypes).map(([type,label]) =>
          <label key={type}><input type="checkbox" checked={settings.restrictedRollTypes.includes(type)} onChange={() => update('restrictedRollTypes', toggle(settings.restrictedRollTypes, type))} /> {label}</label>)}</div>
        <b>Окремі товари ({selectedProducts.length})</b>
        <input type="search" style={fieldStyle} value={search} placeholder="Знайти рол, сет або інший товар" onChange={e => setSearch(e.target.value)} />
        <div style={{ maxHeight: 200, overflow: 'auto', border: '1px solid #ddd', padding: 8 }}>
          {filtered.map(p => <label key={p.id} style={{ display: 'block', padding: 3 }}><input type="checkbox" checked={settings.restrictedProducts.includes(String(p.id))} onChange={() => update('restrictedProducts', toggle(settings.restrictedProducts, String(p.id)))} /> {p.name} ({categoriesLabel[p.category] || p.category})</label>)}
        </div>
        <details>
          <summary>Склад сетів для перевірки вкладених обмежень</summary>
          <select style={{ ...fieldStyle, margin: '8px 0' }} value={setId} onChange={e => setSetId(e.target.value)}>
            <option value="">Оберіть сет</option>{ordered.filter(p => p.category === 'sets').map(p => <option key={p.id} value={String(p.id)}>{p.name}</option>)}
          </select>
          {setId && <div style={{ maxHeight: 200, overflow: 'auto' }}>{ordered.filter(p => String(p.id) !== setId).map(p =>
            <label key={p.id} style={{ display: 'block' }}><input type="checkbox" checked={(settings.setComponents[setId] || []).includes(String(p.id))} onChange={() => update('setComponents', { ...settings.setComponents, [setId]: toggle(settings.setComponents[setId] || [], String(p.id)) })} /> {p.name}</label>)}</div>}
        </details>
        <button type="button" disabled={saving} onClick={save} style={{ background: '#222', color: '#fff', padding: 10, borderRadius: 8, border: 0 }}>{saving ? 'Збереження…' : 'Зберегти'}</button>
        {snapshot.settings.enabled && <button type="button" disabled={saving} onClick={disable} style={{ ...fieldStyle, color: '#922', background: '#fff' }}>Негайно вимкнути обмеження</button>}
        {message && <span role="status">{message}</span>}
      </div>
    </>}
  </section>;
}
