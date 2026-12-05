import express from 'express';
import { deliveryGeocoder } from '../services/delivery-address.mjs';

const router=express.Router();
const lookupAddress=deliveryGeocoder();

router.post('/geocode',async(req,res)=>{
  const {status,...payload}=await lookupAddress(req.body);
  if(status===429)res.set('Retry-After','2');
  res.status(status).set('Cache-Control','no-store').json(payload);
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
