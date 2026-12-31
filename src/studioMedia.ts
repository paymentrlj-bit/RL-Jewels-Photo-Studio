export function canvas(w:number,h:number){
 const c=document.createElement('canvas');c.width=w;c.height=h;return c
}
export async function imageOf(src:string){
 const i=new Image();i.src=src;await i.decode();return i
}
export function cover(c:HTMLCanvasElement,i:HTMLImageElement){
 const s=Math.min(c.width/i.width,c.height/i.height),g=c.getContext('2d')!;
 g.fillStyle='white';g.fillRect(0,0,c.width,c.height);
 g.drawImage(i,(c.width-i.width*s)/2,(c.height-i.height*s)/2,i.width*s,i.height*s)
}
export async function raster(src:string,edge=2400){
 const i=await imageOf(src),s=Math.min(1,edge/Math.max(i.width,i.height));
 const c=canvas(Math.round(i.width*s),Math.round(i.height*s));cover(c,i);return c
}
export function region(base:HTMLCanvasElement,mask:HTMLCanvasElement,x:number,y:number,tolerance:number,remove:boolean){
 const {width:w,height:h}=base,n=w*h;
 const src=base.getContext('2d')!.getImageData(0,0,w,h).data,g=mask.getContext('2d')!,m=g.getImageData(0,0,w,h);
 const q=new Int32Array(n),seen=new Uint8Array(n),seed=Math.floor(y)*w+Math.floor(x);
 let head=0,tail=0;
 function push(p:number){
 if(p<0||p>=n||seen[p])return;
 seen[p]=1;
 if(Math.abs(src[4*p]-src[4*seed])+Math.abs(src[4*p+1]-src[4*seed+1])+Math.abs(src[4*p+2]-src[4*seed+2])<=tolerance*3)q[tail++]=p
 }
 push(seed);
 while(head<tail){
 const p=q[head++];m.data.set([0,163,155,remove?0:255],p*4);
 if(p%w)push(p-1);if(p%w<w-1)push(p+1);push(p+w);push(p-w)
 }
 g.putImageData(m,0,0)
}
export function applyArea(base:HTMLCanvasElement,paint:HTMLCanvasElement,mask:HTMLCanvasElement){
 const g=paint.getContext('2d')!;g.globalCompositeOperation='destination-in';g.drawImage(mask,0,0);
 base.getContext('2d')!.drawImage(paint,0,0);return base
}
export async function clip(frames:string[],vertical:boolean,seconds:number){
 if(!window.MediaRecorder||!MediaRecorder.isTypeSupported('video/webm'))throw Error('WebM recording requires Chrome.');
 const c=canvas(1080,vertical?1920:1080),imgs=await Promise.all(frames.map(imageOf));
 const stream=c.captureStream(24),rec=new MediaRecorder(stream,{mimeType:'video/webm',videoBitsPerSecond:7000000});
 const chunks:Blob[]=[];
 const done=new Promise<Blob>((resolve,reject)=>{
 rec.ondataavailable=e=>{if(e.data.size)chunks.push(e.data)};
 rec.onstop=()=>resolve(new Blob(chunks,{type:'video/webm'}));rec.onerror=()=>reject(Error('Recording failed'))
 });
 try{
 rec.start();
 for(const img of imgs){
 cover(c,img);await new Promise(r=>setTimeout(r,seconds*1000/imgs.length))
 }
 rec.stop();return await done
 }finally{stream.getTracks().forEach(t=>t.stop())}
}
export type Asset={tag?:string,id:string,src:string,name:string,tool:string,time:number,root:string,original:string};
export function library(user:string,asset?:Asset):Promise<Asset[]>{
 return new Promise((resolve,reject)=>{
 const r=indexedDB.open('rl-studio-media-'+user,1);
 r.onupgradeneeded=()=>r.result.createObjectStore('media',{keyPath:'id'});
 r.onerror=()=>reject(Error('Library unavailable'));
 r.onsuccess=()=>{
 const db=r.result,tx=db.transaction('media',asset?'readwrite':'readonly'),store=tx.objectStore('media');
 if(asset)store.put(asset);
 const all=store.getAll();
 tx.oncomplete=()=>{resolve(all.result.sort((a:Asset,b:Asset)=>b.time-a.time));db.close()};
 tx.onabort=()=>{db.close();reject(Error('Local storage full. Download your edit.'))}
 }
 })
}
