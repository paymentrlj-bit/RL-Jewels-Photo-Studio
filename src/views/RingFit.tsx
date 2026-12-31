import {useRef,useState} from 'react';
import {canvas,imageOf} from '../studioMedia';

export function RingFit({source,background,save,close}:{source:string;background:string;save:(data:string)=>Promise<void>;close:()=>void}){
 const [outline,setOutline]=useState(''),[fit,setFit]=useState({x:50,y:50,width:13,angle:0});
 const [placing,place]=useState(false),[error,fail]=useState(''),[saving,setSaving]=useState(false);
 const preview=useRef<HTMLCanvasElement>(null);
 const [layer,setLayer]=useState<HTMLCanvasElement>();
 function draw(bg:HTMLImageElement,ring:HTMLCanvasElement,pos:typeof fit){
  const c=preview.current!;
  c.width=bg.width;c.height=bg.height;
  const g=c.getContext('2d')!;
  g.drawImage(bg,0,0);
  g.translate(c.width*pos.x/100,c.height*pos.y/100);
  g.rotate(pos.angle*Math.PI/180);
  const w=c.width*pos.width/100,h=w*ring.height/ring.width;
  g.imageSmoothingQuality='high';g.shadowColor='#32160088';g.shadowBlur=w*.026;g.shadowOffsetY=w*.018;
  g.drawImage(ring,-w/2,-h/2,w,h)
 }
 const back=useRef<HTMLImageElement>(null);
 async function prepare(){
  try{
   const img=await imageOf(source),bg=await imageOf(background);
   const c=canvas(img.width,img.height),g=c.getContext('2d')!;
   if(!outline.trim()||outline.length>8000||/[^MLZ0-9., \n-]/i.test(outline))throw Error();
   g.clip(new Path2D(outline),'evenodd');g.drawImage(img,0,0);
   const bytes=g.getImageData(0,0,c.width,c.height).data;
   let x=c.width,y=c.height,r=0,b=0;
   for(let i=3;i<bytes.length;i+=4)if(bytes[i]){
    const j=i>>2,u=j%c.width,v=Math.floor(j/c.width);
    x=Math.min(x,u);y=Math.min(y,v);r=Math.max(r,u);b=Math.max(b,v)
   }
   if(r-x<12||b-y<12)throw Error();
   const ring=canvas(r-x+1,b-y+1);ring.getContext('2d')!.drawImage(c,-x,-y);
   back.current=bg;setLayer(ring);place(true);fail('');draw(bg,ring,fit)
  }catch{fail('Trace a closed shape around the ring first.')}
 }
 function move(pos:typeof fit){setFit(pos);if(back.current&&layer)draw(back.current,layer,pos)}
 return <div role="dialog" aria-label="Design lock" style={{position:'fixed',inset:0,zIndex:9999,background:'#201619ef',overflow:'auto',padding:'3vh 4vw',color:'white'}}>
 <div style={{display:'flex',gap:24,alignItems:'center',justifyContent:'center',flexWrap:'wrap'}}>
 <div style={{position:'relative',maxWidth:'92vw',display:placing?'none':'block'}}>
 <img src={source} style={{display:'block',maxHeight:'85vh',maxWidth:'90vw'}} alt="Trace the ring"/>
 <svg style={{position:'absolute',inset:0,width:'100%',height:'100%',cursor:'crosshair'}} ref={el=>{if(el){const i=el.previousElementSibling as HTMLImageElement;const sync=()=>el.setAttribute('viewBox','0 0 '+i.naturalWidth+' '+i.naturalHeight);i.onload=sync;sync()}}} onClick={e=>{
 const el=e.currentTarget,i=el.previousElementSibling as HTMLImageElement,r=el.getBoundingClientRect();
 setOutline(outline+(!outline||outline.trim().endsWith('Z')?' M':' L')+Math.round((e.clientX-r.left)*i.naturalWidth/r.width)+' '+Math.round((e.clientY-r.top)*i.naturalHeight/r.height))
 }}><path d={outline} fill="#fff3" fillRule="evenodd" stroke="#00ffff" strokeWidth="1.5"/></svg>
 </div>
 <canvas ref={preview} style={{display:placing?'block':'none',maxHeight:'88vh',maxWidth:'90vw',cursor:'crosshair'}} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();move({...fit,x:100*(e.clientX-r.left)/r.width,y:100*(e.clientY-r.top)/r.height})}}/>
 <div style={{width:290,display:'grid',gap:12,color:'white',font:'15px system-ui'}}>
 <h2 style={{color:'#f5d9a4'}}>Design lock</h2>
 {!placing?<><p>Tap around the visible ring face. Close the outline, then trace each opening. Exclude the stand and back of the band.</p>
 <button onClick={()=>setOutline(outline.replace(/\s*([ML][^MLZ]*|Z)\s*$/,''))}>Undo point</button>
 <button onClick={()=>setOutline(outline+' Z')}>Close outline</button>
 <textarea aria-label="Outline coordinates" style={{color:'#251923',background:'white',height:60}} placeholder="Outline coordinates" value={outline} onChange={e=>setOutline(e.target.value)}/>
 <button className="accent" onClick={prepare}>Place on model</button></>:<>
 <p>Tap the finger to position the original. Check the edges and scale before saving.</p>
 {(['width','angle','x','y'] as const).map(k=><div key={k}>{k} {fit[k].toFixed(1)}<input aria-label={k} type="range" min={k==='angle'?-180:k==='width'?2:0} max={k==='angle'?180:k==='width'?55:100} step={k==='angle'?1:.1} style={{display:'block',width:'100%'}} value={fit[k]} onChange={e=>move({...fit,[k]:Number(e.target.value)})}/></div>)}
 <button onClick={()=>place(false)}>Adjust outline</button>
 <button className="accent" disabled={saving} onClick={async()=>{setSaving(true);try{await save(preview.current!.toDataURL());close()}catch{fail('Could not save. Keep this window open.')}finally{setSaving(false)}}}>Save version &middot; Free</button></>}
 {error}<button disabled={saving} onClick={close}>Close</button>
 </div></div></div>
}
