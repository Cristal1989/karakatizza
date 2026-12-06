import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDeliveryDirectory } from '../services/delivery-address.mjs';

const router=express.Router();
const registryFile=new URL('../data/delivery/mykolaiv/streets.json',import.meta.url);
const osmFile=new URL('../data/delivery/mykolaiv/osm-addresses.json',import.meta.url);
let directory;
try{
  directory=createDeliveryDirectory(JSON.parse(readFileSync(registryFile,'utf8')),JSON.parse(readFileSync(osmFile,'utf8')));
}catch{
  console.warn('Delivery address directory unavailable');
}

router.post('/geocode',(req,res)=>{
  const {status,...payload}=directory?.lookup(req.body)??{status:503,code:'search_unavailable'};
  res.status(status).set('Cache-Control','no-store').json(payload);
});

router.get('/address-data',(_req,res)=>{
  res.sendFile(fileURLToPath(osmFile),{maxAge:'1d',headers:{'Content-Type':'application/json; charset=utf-8'}});
});

router.post('/route-distance',async(req,res)=>{
  const {customerLat,customerLng,shopLat,shopLng}=req.body||{};
  if(![customerLat,shopLat].every(n=>Number.isFinite(n)&&Math.abs(n)<=90)||
     ![customerLng,shopLng].every(n=>Number.isFinite(n)&&Math.abs(n)<=180))
    return res.status(400).json({error:'Невірні координати'});

  const unavailable=code=>res.status(code).json({error:'Маршрут потребує уточнення'});
  const key=process.env.ORS_API_KEY;
  if(!key)return unavailable(503);
  const timeout=AbortSignal.timeout(10_000);
  try{
    const response=await fetch('https://api.heigit.org/openrouteservice/v2/directions/driving-car/json',{
      method:'POST',headers:{Authorization:key,'Content-Type':'application/json'},
      body:JSON.stringify({coordinates:[[shopLng,shopLat],[customerLng,customerLat]],geometry:false}),
      signal:timeout,redirect:'error',
    });
    if(!response.ok){
      await response.body?.cancel().catch(()=>{});
      return unavailable(response.status===429?429:502);
    }
    const data=await response.json();
    const meters=data?.routes?.[0]?.summary?.distance;
    if(!Number.isFinite(meters)||meters<=0)return unavailable(502);
    return res.json({distanceKm:meters/1000});
  }catch{
    return unavailable(timeout.aborted?504:502);
  }
});

export default router;
