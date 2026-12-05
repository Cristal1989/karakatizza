import {useState} from 'react';
import {getRetailStatus,resolveRetailOperation,saveRetailCategory} from '../api/productsApi';

const empty={name:'',sort:10,visible:true,archived:false};
const labels={pending:'Очікує синхронізації',sending:'Публікується',sent:'Синхронізовано',conflict:'Конфлікт',
  error:'Помилка синхронізації',discarded:'Прийнято рішення'};
const fields={name:'Назва',price:'Ціна',categoryId:'Категорія',sort:'Порядок',visible:'Видимість',archived:'Архів'};
const format=(key,value)=>key==='price'&&typeof value==='number'?`${(value/100).toFixed(2)} грн`:
  typeof value==='boolean'?(value?'Так':'Ні'):value==null?'—':String(value);

export default function RetailAdminPanel({categories,refresh}){
  const [category,setCategory]=useState(null),[status,setStatus]=useState(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const update=async task=>{
    setBusy(true);setError('');
    try{await task();setStatus(await getRetailStatus());}catch(problem){setError(problem.message);}finally{setBusy(false);}
  };
  return <details style={{background:'#fff',borderRadius:'20px',padding:'18px 24px'}} onToggle={event=>{if(event.currentTarget.open&&!status&&!busy)update(async()=>{});}}>
    <summary style={{cursor:'pointer',fontWeight:700}}>Синхронізація з KaraPOS і категорії</summary>
    {error&&<p role="alert">{error}</p>}
    {status&&<p>{status.binding_ready?'Обмін налаштовано':'Потрібно підтвердити зіставлення'} · {status.unmapped} не зіставлено із сайтом
      {status.last_sync_at&&<> · Остання синхронізація {new Date(status.last_sync_at).toLocaleString('uk-UA')}</>}</p>}
    <div style={{display:'flex',gap:8,flexWrap:'wrap',margin:'12px 0'}}>
      <button type="button" disabled={busy} onClick={()=>update(async()=>{})}>Оновити журнал</button>
      <button type="button" disabled={busy} onClick={()=>setCategory({...empty})}>Додати категорію</button>
      {categories.map(row=><button type="button" key={row.id} disabled={busy} onClick={()=>setCategory({...row,base:row})}>{row.name}</button>)}
    </div>
    {category&&<form style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}} onSubmit={event=>{
      event.preventDefault();update(async()=>{await saveRetailCategory(category);setCategory(null);await refresh();});
    }}>
      <label>Назва <input maxLength={240} required value={category.name} onChange={event=>setCategory({...category,name:event.target.value})}/></label>
      <label>Порядок <input type="number" min="0" max="100000" required value={category.sort}
        onChange={event=>setCategory({...category,sort:Number(event.target.value)})}/></label>
      <label><input type="checkbox" checked={category.visible} onChange={event=>setCategory({...category,visible:event.target.checked,
        archived:event.target.checked?false:category.archived})}/> На сайті</label>
      <label><input type="checkbox" checked={category.archived} onChange={event=>setCategory({...category,archived:event.target.checked,
        visible:event.target.checked?false:category.visible})}/> В архіві</label>
      <button disabled={busy}>Зберегти</button><button type="button" onClick={()=>setCategory(null)}>Скасувати</button>
    </form>}
    {status?.operations?.length>0&&<ul style={{display:'grid',gap:8,paddingLeft:18}}>
      {status.operations.map(row=><li key={row.id}><strong>{labels[row.state]}</strong> · {new Date(row.created_at).toLocaleString('uk-UA')}
        {!!row.changes?.length&&<> · {row.changes.length} поз.</>}
        {row.state==='error'&&<button type="button" disabled={busy} onClick={()=>update(()=>resolveRetailOperation(row.id,'retry'))}>Повторити</button>}
        {row.state==='conflict'&&<div>
          {(row.detail?.rows||[]).flatMap(item=>(item.fields||[]).map(conflict=><p key={`${item.id}:${conflict.field}`}>
            {fields[conflict.field]||conflict.field} · сайт {format(conflict.field,conflict.incoming)} · KaraPOS {format(conflict.field,conflict.current)}
          </p>))}
          <button type="button" disabled={busy} onClick={()=>update(()=>resolveRetailOperation(row.id,'remote'))}>Залишити версію KaraPOS</button>{' '}
          <button type="button" disabled={busy} onClick={()=>update(()=>resolveRetailOperation(row.id,'site'))}>Опублікувати версію сайту</button>
        </div>}
      </li>)}
    </ul>}
    {status?.incoming?.length>0&&<details><summary>Історія отриманих змін</summary><ul>
      {status.incoming.map(event=><li key={`${event.operation_id}:${event.seq}`}>{new Date(event.created_at).toLocaleString('uk-UA')}
        {' · '}{event.source==='karapos'?'KaraPOS':'Сайт'} · {event.changes.length} поз.</li>)}
    </ul></details>}
  </details>;
}
