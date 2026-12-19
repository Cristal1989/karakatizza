import { useEffect, useState } from 'react';
import { adminFetch } from '../api/auth';
import { API_BASE_URL } from '../api/productsApi';
import { formatPowerTime } from '../context/PowerMenuContext';

const endpoint = API_BASE_URL + '/power-menu/admin';
const categoriesLabel = { sushi_burger: 'Суші-бургери', rolls: 'Роли', sets: 'Сети', snacks: 'Закуски', extras: 'Додатки' };
const rollTypes = { cold: 'Холодні', fried: 'Смажені', baked: 'Запечені', rice_free: 'Без рису' };
const groupStyle = { border: '1px solid #ececf3', borderRadius: 16, padding: 14, margin: 0, minWidth: 0 };
const groupTitle = { fontSize: 15, fontWeight: 700, color: '#222', margin: '0 0 10px' };
const checkboxStyle = { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', minHeight: 36, cursor: 'pointer', fontSize: 14 };
const badgeStyle = (background, color) => ({ background, color, borderRadius: 10, fontSize: 13, fontWeight: 700, padding: '6px 10px' });
const gridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(155px,100%),1fr))', gap: 12 };
const labelStyle = { display: 'block', minWidth: 0, color: '#222', fontSize: 14, fontWeight: 600 };
const listStyle = { maxHeight: 260, overflowY: 'auto', border: '1px solid #ececf3', borderRadius: 12, marginTop: 10 };

export default function PowerMenuAdmin({ products, styles }) {
  const [snapshot, setSnapshot] = useState(null);
  const [settings, setSettings] = useState(null);
  const [message, setMessage] = useState('');
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [setId, setSetId] = useState('');
  const [manualMinutes, setManualMinutes] = useState('');
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [messageError, setMessageError] = useState(false);
  async function load(initialize = false) {
    try {
      const response = await adminFetch(endpoint);
      if (!response.ok) throw Error('Не вдалося отримати стан');
      const data = await response.json();
      setSnapshot(data);
      if (initialize) setSettings(data.settings);
    } catch (error) { setMessage(error.message); setMessageError(true); }
  }
  useEffect(() => {
    load(true);
    const timer = setInterval(() => load(), 30_000);
    return () => clearInterval(timer);
  }, []);
  async function save() {
    setSaving(true); setMessage(''); setMessageError(false);
    try {
      const response = await adminFetch(endpoint, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...settings, manualMinutes: manualMinutes ? Number(manualMinutes) : null })
      });
      const data = await response.json();
      if (!response.ok) throw Error(data.message);
      setSnapshot(data); setSettings(data.settings); setManualMinutes(''); setMessage('Налаштування збережено');
    } catch (error) { setMessage(error.message); setMessageError(true); }
    finally { setSaving(false); }
  }
  async function disable() {
    setSaving(true); setMessage(''); setMessageError(false);
    try {
      const response = await adminFetch(endpoint + '/disable', { method: 'POST' });
      if (!response.ok) throw Error('Не вдалося вимкнути обмеження');
      setSnapshot(previous => ({ ...previous, settings: { ...previous.settings, enabled: false } }));
      setSettings(previous => ({ ...previous, enabled: false }));
      await load(true);
      setMessageError(false);
      setMessage('Обмеження вимкнено');
    } catch (error) { setMessage(error.message); setMessageError(true); }
    finally { setSaving(false); setConfirmDisable(false); }
  }
  const update = (key, value) => setSettings(previous => ({ ...previous, [key]: value }));
  const toggle = (values, value) => values.includes(value) ? values.filter(v => v !== value) : [...values, value];
  const ordered = [...products].sort((a, b) => a.name.localeCompare(b.name, 'uk'));
  const categories = [...new Set(ordered.map(p => p.category).filter(Boolean))].sort();
  const selectedIds = new Set(settings?.restrictedProducts || []);
  const selectedFirst = (rows, ids) => rows.slice().sort((a, b) => Number(ids.has(String(b.id))) - Number(ids.has(String(a.id))));
  const selectedProducts = ordered.filter(p => selectedIds.has(String(p.id)));
  const filtered = selectedFirst(ordered.filter(p => p.name.toLocaleLowerCase('uk').includes(search.trim().toLocaleLowerCase('uk'))), selectedIds);
  const componentIds = new Set(settings?.setComponents[setId] || []);
  const components = selectedFirst(ordered.filter(p => String(p.id) !== setId), componentIds);
  const time = value => value ? formatPowerTime(value) : '—';
  const fieldStyle = { ...styles.input, boxSizing: 'border-box', minWidth: 0, font: 'inherit', background: '#fff' };
  const actionStyle = { ...styles.action, opacity: saving ? 0.7 : 1 };
  const secondaryStyle = { ...styles.action, background: '#f3f4f6', color: '#222' };
  const dangerStyle = { ...styles.action, background: '#fff1f2', color: '#b91c1c', border: '1px solid #fecaca' };
  const check = (checked, onChange) => <input type="checkbox" style={{ accentColor: '#e56a45', flexShrink: 0 }} checked={checked} onChange={onChange}/>;
  return <section className="power-menu-admin" style={{ ...styles.card, minWidth: 0 }}>
    <h2 style={styles.title}>Робота без світла</h2>
    <p style={styles.description}>Графік електропостачання, режим роботи та доступність меню.</p>
    {!settings ? <div style={{ marginTop: 16 }}><p>{message || 'Завантаження налаштувань…'}</p>{message && <button type="button" style={secondaryStyle} onClick={() => load(true)}>Оновити</button>}</div> : <>
      <div style={{ ...groupStyle, background: '#f7f7fb', margin: '16px 0', display: 'grid', gap: 12, fontSize: 14 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <span style={badgeStyle(snapshot.mode === 'LIMITED' ? '#fff1d9' : '#ecfdf3', snapshot.mode === 'LIMITED' ? '#854d0e' : '#166534')}>{snapshot.mode === 'LIMITED' ? 'Обмежене меню' : 'Повне меню'}</span>
          <span style={snapshot.settings.observe ? badgeStyle('#eff6ff','#1d4ed8') : snapshot.settings.enabled ? badgeStyle('#ecfdf3','#166534') : badgeStyle('#e5e7eb','#374151')}>{snapshot.settings.observe ? 'Спостереження · без обмежень' : snapshot.settings.enabled ? 'Комерційний режим · увімкнено' : 'Обмеження вимкнено'}</span>
          <span style={badgeStyle(snapshot.apiStatus === 'ok' ? '#ecfdf3' : '#fff1d9', snapshot.apiStatus === 'ok' ? '#166534' : '#854d0e')}>API: {({ ok: 'Працює', degraded: 'Помилка', idle: 'Очікування' })[snapshot.apiStatus] || snapshot.apiStatus}</span>
        </div>
        <div style={gridStyle}>
          {[['Останнє оновлення',time(snapshot.fetchedAt)],['Найближче обмеження',time(snapshot.nextAt)],['Відновлення світла',time(snapshot.recoveryAt)]].map(([label,value]) =>
            <div key={label} style={{ minWidth: 0 }}><div style={{ color: '#666', fontSize: 12, marginBottom: 3 }}>{label}</div><strong>{value}</strong></div>)}
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 16px', color: '#555', fontSize: 13 }}>
          <strong>Обмежених товарів за налаштуваннями: {snapshot.restrictedIds.length}</strong>
          <span>Причина: {({ manual: 'Ручне керування', schedule: 'Графік', 'no-schedule': 'Немає достовірного графіка' })[snapshot.reason]}</span>
          <span>{snapshot.coverage ? 'Є підтверджений графік' : 'Немає графіка на поточний час'}</span>
        </div>
        {snapshot.apiStatus === 'degraded' && <span style={{ color: '#854d0e' }}>Використовується останній достовірний графік.</span>}
      </div>
      <div style={{ display: 'grid', gap: 14 }}>
        <fieldset style={groupStyle}>
          <legend style={groupTitle}>Режим роботи</legend>
          <label style={{ ...checkboxStyle, borderRadius: 10, background: settings.enabled && !settings.observe ? '#ecfdf3' : '#f9fafb' }}>{check(settings.enabled,e=>update('enabled',e.target.checked))} Застосовувати обмеження для покупців</label>
          <label style={{ ...checkboxStyle, borderRadius: 10, marginTop: 6, background: settings.observe ? '#eff6ff' : '#f9fafb' }}>{check(settings.observe,e=>update('observe',e.target.checked))} Режим спостереження (без змін для покупців)</label>
        </fieldset>
        <fieldset style={groupStyle}>
          <legend style={groupTitle}>Графік і час</legend>
          <div style={gridStyle}>
            <label style={labelStyle}>Група<select style={fieldStyle} value={settings.group} onChange={e=>update('group',e.target.value)}>
              {Array.from({ length: 6 }, (_, i) => i+1).flatMap(n=>[1,2].map(m=><option key={n+'.'+m}>{n+'.'+m}</option>))}
            </select></label>
            <label style={labelStyle}>Режим<select style={fieldStyle} value={settings.mode} onChange={e=>update('mode',e.target.value)}>
              <option value="AUTO">AUTO — за графіком</option><option value="FULL">FULL — повне</option><option value="LIMITED">LIMITED — обмежене</option>
            </select></label>
            {settings.mode!=='AUTO'&&<label style={labelStyle}>Ручний режим (хв)<input type="number" min="1" max="1440" style={fieldStyle} value={manualMinutes} onChange={e=>setManualMinutes(e.target.value)}/><small>Діє до {time(settings.manualUntil)}</small></label>}
            {[['bufferMinutes','Буфер до вимкнення (хв)'],['prepMinutes','Приготування (хв)'],['deliveryMinutes','Доставка (хв)']].map(([key,label])=>
              <label key={key} style={labelStyle}>{label}<input type="number" min={key==='prepMinutes'?1:0} max={key==='bufferMinutes'?120:180} style={fieldStyle} value={settings[key]} onChange={e=>update(key,Number(e.target.value))}/></label>)}
          </div>
        </fieldset>
        <fieldset style={groupStyle}>
          <legend style={groupTitle}>Обмежене меню</legend>
          <h3 style={groupTitle}>Обмежені категорії</h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{categories.map(category=>
            <label key={category} style={checkboxStyle}>{check(settings.restrictedCategories.includes(category),()=>update('restrictedCategories',toggle(settings.restrictedCategories,category)))} {categoriesLabel[category]||category}</label>)}</div>
          <h3 style={{ ...groupTitle, marginTop: 12 }}>Обмежені типи ролів</h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{Object.entries(rollTypes).map(([type,label])=>
            <label key={type} style={checkboxStyle}>{check(settings.restrictedRollTypes.includes(type),()=>update('restrictedRollTypes',toggle(settings.restrictedRollTypes,type)))} {label}</label>)}</div>
          <details style={{ borderTop: '1px solid #ececf3', paddingTop: 12, marginTop: 10 }}>
            <summary style={{ ...groupTitle, cursor: 'pointer', marginBottom: 0 }}>Окремі товари ({selectedProducts.length} вибрано)</summary>
            <input type="search" style={{ ...fieldStyle, marginTop: 12 }} value={search} placeholder="Знайти рол, сет або інший товар" aria-label="Пошук товарів" onChange={e=>setSearch(e.target.value)}/>
            <div style={listStyle} aria-label="Окремі товари">
              {filtered.map(p=><label key={p.id} style={{ ...checkboxStyle, borderBottom: '1px solid #f2f3f5', background: selectedIds.has(String(p.id)) ? '#fff7ed' : '#fff' }}>{check(selectedIds.has(String(p.id)),()=>update('restrictedProducts',toggle(settings.restrictedProducts,String(p.id))))}
                <span>{p.name} <small style={{color:'#666'}}>({categoriesLabel[p.category]||p.category})</small></span></label>)}
              {!filtered.length&&<div style={{padding:12,color:'#666'}}>Товарів не знайдено</div>}
            </div>
          </details>
          <details style={{ borderTop: '1px solid #ececf3', paddingTop: 12, marginTop: 14 }}>
            <summary style={{ ...groupTitle, cursor: 'pointer', marginBottom: 0 }}>Склад сетів для перевірки вкладених обмежень</summary>
            <select style={{ ...fieldStyle, marginTop: 12 }} aria-label="Оберіть сет" value={setId} onChange={e=>setSetId(e.target.value)}>
              <option value="">Оберіть сет</option>{ordered.filter(p=>p.category==='sets').map(p=><option key={p.id} value={String(p.id)}>{p.name}</option>)}
            </select>
            {setId&&<div style={listStyle}>{components.map(p=><label key={p.id} style={{...checkboxStyle,borderBottom:'1px solid #f2f3f5',background:componentIds.has(String(p.id))?'#fff7ed':'#fff'}}>{check(componentIds.has(String(p.id)),()=>update('setComponents',{...settings.setComponents,[setId]:toggle(settings.setComponents[setId]||[],String(p.id))}))} {p.name}</label>)}</div>}
          </details>
        </fieldset>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          <button type="button" disabled={saving} onClick={save} style={actionStyle}>{saving?'Збереження…':'Зберегти'}</button>
          {snapshot.settings.enabled&&!confirmDisable&&<button type="button" disabled={saving} onClick={()=>setConfirmDisable(true)} style={dangerStyle}>Негайно вимкнути обмеження</button>}
        </div>
        {snapshot.settings.enabled&&confirmDisable&&<div role="alert" style={{ ...groupStyle, background:'#fff1f2', color:'#991b1b' }}>
          <strong>Вимкнути обмеження для покупців негайно?</strong>
          <div style={{display:'flex',flexWrap:'wrap',gap:8,marginTop:12}}>
            <button type="button" disabled={saving} onClick={disable} style={dangerStyle}>Так, вимкнути</button>
            <button type="button" disabled={saving} onClick={()=>setConfirmDisable(false)} style={secondaryStyle}>Скасувати</button>
          </div>
        </div>}
        {message&&<div role="status" style={{padding:'12px 14px',borderRadius:12,background:messageError?'#fef2f2':'#ecfdf3',color:messageError?'#b91c1c':'#166534',fontSize:14,fontWeight:600}}>{message}</div>}
      </div>
    </>}
  </section>;
}
