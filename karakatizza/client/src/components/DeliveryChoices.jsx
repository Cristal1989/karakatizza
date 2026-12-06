export default function DeliveryChoices({choices,onChoose,disabled}) {
  if(!choices?.length)return null;
  return <div role="group" aria-label="Уточнення адреси" style={{display:'grid',gap:'5px',maxHeight:'135px',overflowY:'auto'}}>
    {choices.map((choice,index)=><div key={choice.id} style={{display:'flex',gap:'6px',alignItems:'center'}}>
      <button type="button" disabled={disabled} onClick={()=>onChoose(choice.id)}
        style={{flex:1,minHeight:'32px',border:'1px solid #ead8b6',borderRadius:'9px',background:'#fff',padding:'5px 8px',textAlign:'left',color:'#29221e',fontWeight:650}}>
        {choice.label}{Number.isFinite(choice.lat)?` · ${index+1}`:''}
      </button>
      {Number.isFinite(choice.lat)&&Number.isFinite(choice.lng)&&<a
        href={`https://www.openstreetmap.org/?mlat=${choice.lat}&mlon=${choice.lng}#map=19/${choice.lat}/${choice.lng}`}
        aria-label={`Показати будинок ${index+1} на мапі`} target="_blank" rel="noreferrer" style={{fontSize:'12px'}}>Мапа</a>}
    </div>)}
  </div>;
}
