import express from 'express';
import sharp from 'sharp';
import {requireManager,requireAuth} from '../auth/session';
import {config,isGeminiConfigured} from '../config';
import {isMaintenanceOn} from '../maintenance';
import {getBlockingIssue} from '../queue/systemStatus';
import {getGeminiClient,MODEL_ENHANCE_DEFAULT,COST_PER_CALL_USD} from '../ai/client';
import {enhanceImage} from '../ai/operations';
import {prompt} from '../../src/studioTools';
export const creativeRouter=express.Router();
const model=config.catalogueImageModel||MODEL_ENHANCE_DEFAULT;
let busy=false;
function state(){
 const price=COST_PER_CALL_USD[model]*config.usdToInrRate;
 const reason=process.env.STUDIO_CREATIVE_MAINTENANCE !== 'off'?'AI Studio is under maintenance':isMaintenanceOn()?'Maintenance is on':process.env.STUDIO_CREATIVE_LIVE!=='1'||config.catalogueMedia!=='live'?'AI generation paused':!isGeminiConfigured()||getBlockingIssue()?'AI unavailable':!Number.isFinite(price)||price<=0?'Price unavailable':'';
 return {reason,price:reason?null:Math.round(price*100)/100};
}
creativeRouter.get('/creative/status',requireAuth,requireManager,(_req,res)=>{res.json(state())});
async function decode(value:string){
 if(typeof value!=='string'||!/^data:image\/(png|jpeg|webp);base64,/.test(value)||value.length>9500000)throw Error();
 const data=await sharp(Buffer.from(value.split(',')[1],'base64'),{limitInputPixels:25000000}).rotate().resize({width:2400,height:2400,fit:'inside',withoutEnlargement:true}).flatten({background:'white'}).jpeg({quality:96}).toBuffer();
 return {base64:data.toString('base64'),mimeType:'image/jpeg',label:'Reference',kind:'angle' as const};
}
creativeRouter.post('/creative/render',requireAuth,requireManager,async(req,res)=>{
 const status=state();
 if(status.reason||busy||req.body?.confirmedPrice!==status.price){res.status(409).json({error:status.reason||'Busy or price changed. Review the estimate.'});return}
 busy=true;
 let sent=false;
 try{
 const {mode,preset,settings,images,masked}=req.body;
 if((mode==='Retouch'&&((settings?.note&&!masked)||images?.length!==(masked?2:1)))||(mode!=='Retouch'&&masked))throw Error();
 if(!Array.isArray(images)||!images.length||images.length>3||!settings)throw Error();
 const text=prompt(mode,preset,settings,images.length-1,!!masked);
 const [first,...others]=await Promise.all(images.map(decode));
 if(state().reason)throw Error();
 sent=true;
 const result=await enhanceImage(getGeminiClient(),model,first.base64,first.mimeType,text,settings.ratio==='Portrait'?'3:4':'1:1',others);
 if(!result)throw Error();
 res.set('Cache-Control','no-store').json({image:'data:'+result.mimeType+';base64,'+result.imageBase64});
 }catch{res.status(sent?502:400).json({error:sent?'No output returned. Check billing before trying again.':'Check source images and settings.'})}
 finally{busy=false}
});
