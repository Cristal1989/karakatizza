import { useId } from 'react';

export default function DeliveryAddressFields({address,onChange,disabled=false,inputStyle,labelStyle}) {
  const hints=useId();
  const fields=[
    ['city','Населений пункт','Миколаїв','address-level2'],
    ['street','Вулиця','Соборна','address-line1'],
    ['house','Будинок','1','off'],
    ['entrance','Під’їзд','','off'],
    ['floor','Поверх','','off'],
    ['apartment','Квартира','','address-line2'],
  ];
  return <div style={{display:'grid',gridTemplateColumns:'repeat(2,minmax(0,1fr))',gap:'8px'}}>
    {address.raw && <label style={{gridColumn:'1 / -1'}}>Попередня адреса
      <input value={address.raw} maxLength={250} disabled={disabled} style={inputStyle}
        onChange={event=>onChange({...address,raw:event.target.value})}/>
    </label>}
    {fields.map(([key,label,placeholder,autoComplete])=>
      <label key={key} style={key==='city'||key==='street'?{gridColumn:'1 / -1'}:undefined}>
        <span style={labelStyle}>{label}</span>
        <input value={address[key]} disabled={disabled} style={inputStyle} placeholder={placeholder} autoComplete={autoComplete}
          list={key==='city'?hints:undefined} maxLength={key==='street'?120:key==='city'?100:35}
          onChange={event=>onChange({...address,[key]:event.target.value})}/>
      </label>
    )}
    <datalist id={hints}><option value="Миколаїв"/><option value="Николаев"/></datalist>
  </div>;
}
