import {RingFit} from './RingFit';
import {useEffect,useRef,useState,type PointerEvent} from 'react';
import {Brush,Eraser,WandSparkles,Move,Crop,RotateCw,SlidersHorizontal,Scaling,Upload,Download,Images,Undo2} from 'lucide-react';
import {analyzeImageQuality} from '../utils/imagePreflight';
import {api} from '../api';
import type {Product} from '../types';
import {tools,options,type Mode} from '../studioTools';
import {canvas,clip,library,raster,region,applyArea,imageOf,type Asset} from '../studioMedia';
import './CreativeStudio.css';
const actions={Brush,Eraser,Object:WandSparkles,Move,Crop,Rotate:RotateCw,Adjust:SlidersHorizontal,Resize:Scaling};
type Action=keyof typeof actions;
const defaults={Brightness:100,Contrast:100,Saturation:100};
const startSettings:Record<string,string>={size:'M',finger:'Ring',hand:'Left',model:'Female',scene:'Ivory silk',quality:'High',ratio:'Square'};
export function CreativeStudio({userId,products,active,darkMode,onToggleDark}:{userId:string;products:Product[];active:boolean;darkMode?:boolean;onToggleDark?:()=>void}){
 const [fitting,fit]=useState<{source:string;background:string}>();
 const [page,phone]=useState('Edit');
 function panel(next:string){phone(next);requestAnimationFrame(()=>window.scrollTo({top:0,behavior:'instant'}))}
 const [warnings,warn]=useState<string[]>([]),[validation,validate]=useState(true);
 const [jobs,record]=useState<{name:string;state:string;msg:string;id:string}[]>([]),[jobFilter,jobStatus]=useState('All');
 const [from,since]=useState(''),[to,until]=useState(''),[tag,tagAs]=useState(''),[selected,check]=useState<string[]>([]);
 const [mode,setMode]=useState<Mode>('Retouch'),[preset,setPreset]=useState('Precision'),[opts,setOpts]=useState(startSettings);
 const [tool,setTool]=useState<Action>('Brush'),[settings,setSettings]=useState(defaults),[angle,rotate]=useState(0),[edge,resize]=useState(1600);
 const [items,list]=useState<Asset[]>([]),[asset,select]=useState<Asset>(),[frames,attach]=useState<string[]>([]);
 const [gallery,show]=useState(false),[filter,choose]=useState('All'),[search,query]=useState(''),[sort,order]=useState(false);
 const [status,report]=useState({reason:'AI paused',price:null as number|null}),[busy,work]=useState(''),[error,fail]=useState('');
 const [zoom,scale]=useState(1),[width,brush]=useState(48),[tolerance,sensitivity]=useState(26),[remove,subtract]=useState(false);
 const [compare,split]=useState(100),[masked,mark]=useState(false),[ready,loaded]=useState(false),[seconds,duration]=useState(6);
 const [box,crop]=useState<number[]>(),[video,play]=useState(''),[localDark,setLocalDark]=useState(false),[history,versions]=useState(false);
 const dark=darkMode??localDark;
 const theme=(next:boolean)=>{if(onToggleDark)onToggleDark();else setLocalDark(next)};
 const base=useRef<HTMLCanvasElement>(null),mask=useRef<HTMLCanvasElement>(null),viewport=useRef<HTMLDivElement>(null);
 const undo=useRef<ImageData[]>([]),drag=useRef<number[]>([]),input=useRef<HTMLInputElement>(null);
 const src=asset?.src,original=asset?.original;
 const set=(k:string,v:string)=>setOpts(s=>({...s,[k]:v}));
 const filterCss='brightness('+settings.Brightness+'%) contrast('+settings.Contrast+'%) saturate('+settings.Saturation+'%)';
 const clear=()=>{const m=mask.current;if(m)m.getContext('2d')!.clearRect(0,0,m.width,m.height);mark(false);undo.current=[];crop(undefined)};
 const pick=(a:Asset)=>{phone("Edit");loaded(false);select({...a});show(false);split(100);scale(1);clear();setSettings(defaults);rotate(0);play('');fail('')};
 useEffect(()=>{if(!active)return;
 api.creativeStatus().then(report).catch(()=>report({reason:'AI offline',price:null}));
 library(userId).then(list).catch(()=>fail('Local gallery unavailable.'));
 },[active,userId]);
 useEffect(()=>()=>{if(video)URL.revokeObjectURL(video)},[video]);
 useEffect(()=>{if(!asset||gallery||!active)return;loaded(false);let stop=false;
 raster(asset.src).then(c=>{
 if(stop||!base.current||!mask.current)return;
 for(const x of [base.current,mask.current]){x.width=c.width;x.height=c.height}
 base.current.getContext('2d')!.drawImage(c,0,0);clear();resize(Math.max(c.width,c.height));loaded(true)
 }).catch(()=>fail('Unable to display that image.'));return()=>{stop=true}
 },[asset,gallery,active]);
 useEffect(()=>{
 let stale=false;warn([]);
 if(active&&validation&&src&&ready&&!gallery){
 const b=base.current!;
 const issues=Math.min(b.width,b.height)<1000?['Below 1000 px on the short side. Use a larger original for website detail.']:[];
 warn(issues);
 analyzeImageQuality(src).then(q=>{if(!stale)warn([...issues,...q.issues.map(x=>x.message)])}).catch(()=>{if(!stale)warn([...issues,'Quality check unavailable'])});
 }
 return()=>{stale=true}
 },[active,validation,src,ready,gallery]);
 async function run(title:string,fn:()=>Promise<void>){
 if(busy)return;
 const id=crypto.randomUUID(),name=title+' / '+preset;
 const finish=(state:string,msg='')=>record(rows=>rows.map(x=>x.id===id?{...x,state,msg}:x));
 work(title);fail('');record(rows=>[{name,state:'Running',msg:'',id},...rows].slice(0,40));
 try{await fn();finish('Done')}catch(e){const msg=e instanceof Error?e.message:'Could not finish.';fail(msg);finish('Failed',msg)}finally{work('')}
 }
 async function save(data:string,name:string,kind:string,fresh=false){
 const id=crypto.randomUUID(),a={id,src:data,name,tool:kind,time:Date.now(),root:fresh?id:asset?.root||id,original:fresh?data:original||data};
 pick(a);list(prev=>[a,...prev]);list(await library(userId,a))
 }
 async function upload(files:FileList|null,extra=false){
 if(!files?.length)return;
 const selected=Array.from(files).slice(0,extra?8:16);
 await run('Opening photos',async()=>{
 for(const f of selected){
 if(!/^image\/(png|webp|jpeg)$/.test(f.type)||f.size>25000000)throw Error('Use JPG, PNG or WebP under 25 MB.');
 const u=URL.createObjectURL(f);
 try{const data=(await raster(u)).toDataURL('image/jpeg',.97);
 if(extra)attach(old=>[...old,data].slice(-(mode==='Video'?8:preset==='Set'?2:1)));else await save(data,f.name,'Uploads',true)
 }finally{URL.revokeObjectURL(u)}
 }
 })
 }
 function press(e:PointerEvent<HTMLCanvasElement>,start=false){
 if(!ready||busy||compare<100)return;
 const m=e.currentTarget,r=m.getBoundingClientRect(),g=m.getContext('2d')!,p=viewport.current!;
 const x=Math.max(0,Math.min(m.width-1,(e.clientX-r.left)*m.width/r.width)),y=Math.max(0,Math.min(m.height-1,(e.clientY-r.top)*m.height/r.height));
 if(start){
 m.setPointerCapture(e.pointerId);drag.current=[x,y,e.clientX,e.clientY,p.scrollLeft,p.scrollTop];
 if(['Object','Brush','Eraser'].includes(tool)){
 undo.current.push(g.getImageData(0,0,m.width,m.height));if(undo.current.length>4)undo.current.shift()
 }
 if(tool==='Object'){region(base.current!,m,x,y,tolerance,remove);mark(true);return}
 }
 if(!m.hasPointerCapture(e.pointerId)||!drag.current.length)return;
 const [a,b,c,d,l,t]=drag.current;
 if(tool==='Move'){p.scrollTo(l+c-e.clientX,t+d-e.clientY);return}
 if(tool==='Crop'){crop([Math.min(x,a),Math.min(y,b),Math.abs(x-a),Math.abs(y-b)]);return}
 if(tool!=='Brush'&&tool!=='Eraser')return;
 g.globalCompositeOperation=tool==='Brush'?'source-over':'destination-out';g.lineCap='round';g.lineWidth=width;g.strokeStyle='#00a59a';
 g.beginPath();g.moveTo(a,b);g.lineTo(x+.01,y+.01);g.stroke();drag.current=[x,y];mark(true)
 }
 async function edit(){
 const b=base.current!;let out=canvas(b.width,b.height);
 if(tool==='Crop'){
 if(!box||box[2]<12||box[3]<12)throw Error('Drag a crop rectangle first.');
 const [x,y,w,h]=box;out=canvas(w,h);out.getContext('2d')!.drawImage(b,x,y,w,h,0,0,w,h)
 }else if(tool==='Rotate'){
 if(angle%180)out=canvas(b.height,b.width);
 const g=out.getContext('2d')!;g.translate(out.width/2,out.height/2);g.rotate(angle*Math.PI/180);g.drawImage(b,-b.width/2,-b.height/2)
 }else if(tool==='Resize'){
 if(edge<100||edge>4096)throw Error('Choose 100 to 4096 px.');
 const s=edge/Math.max(b.width,b.height);out=canvas(Math.round(b.width*s),Math.round(b.height*s));out.getContext('2d')!.drawImage(b,0,0,out.width,out.height)
 }else{
 const g=out.getContext('2d')!;g.filter=filterCss;g.drawImage(b,0,0);
 if(masked){const copy=canvas(b.width,b.height);copy.getContext('2d')!.drawImage(b,0,0);out=applyArea(copy,out,mask.current!)}
 }
 await save(out.toDataURL('image/png'),tool,'Local edits')
 }
 async function generate(){
 if(status.reason||status.price===null||!ready)return;
 const b=base.current!,m=mask.current!,useMask=mode==='Retouch'&&masked;
 const locked=opts.designLock==='on'&&(mode==='Fashion'||(mode==='Try-On'&&preset==='Ring'));
 if(locked&&frames.length)throw Error('Remove optional references for design lock.');
 const images=[b.toDataURL('image/jpeg',.98)];
 if(locked){
 const guide=canvas(512,512),ctx=guide.getContext('2d')!;
 ctx.fillStyle='white';ctx.fillRect(0,0,512,512);images[0]=guide.toDataURL()
 }
 if(useMask){
 const c=canvas(b.width,b.height),g=c.getContext('2d')!;g.drawImage(m,0,0);g.globalCompositeOperation='source-in';g.fillStyle='white';g.fillRect(0,0,c.width,c.height);g.globalCompositeOperation='destination-over';g.fillStyle='black';g.fillRect(0,0,c.width,c.height);images.push(c.toDataURL())
 }else if(mode!=='Retouch')images.push(...frames.slice(0,preset==='Set'?2:1));
 if(opts.note&&mode==='Retouch'&&!useMask)throw Error('Select the area with Brush or Object before a custom edit.');
 if(!window.confirm('Generate one '+preset+' image? Estimated cost ₹'+status.price+'. No automatic retry.'))throw Error('Cancelled before sending.');
 const data=await api.creativeRender({mode,preset,settings:{...opts,ratio:useMask?(b.height>b.width?'Portrait':'Square'):opts.ratio},masked:useMask,images,confirmedPrice:status.price});
 let result=data.image;
 if(useMask){
 const cut=canvas(b.width,b.height),copy=canvas(b.width,b.height);
 copy.getContext('2d')!.drawImage(b,0,0);cut.getContext('2d')!.drawImage(await imageOf(result),0,0,b.width,b.height);
 result=applyArea(copy,cut,m).toDataURL()
 }
 if(locked&&src){
 fit({source:src,background:result});
 await save(result,'Model base',mode);
 return
 }
 await save(result,preset,mode)
 }
 const field=(k:keyof typeof options)=><label key={k}>{k}<select value={opts[k]} onChange={e=>set(k,e.target.value)}>{options[k].map(v=><option key={v}>{v}</option>)}</select></label>;
 const toggle=(k:string,name:string)=><label key={k}><input type="checkbox" checked={opts[k]==='on'} onChange={e=>set(k,e.target.checked?'on':'off')}/> {name}</label>;
 const found=items.filter(a=>(!from||a.time>=new Date(from+'T00:00:00').getTime())&&(!to||a.time<=new Date(to+'T23:59:59.999').getTime())&&(filter==='All'||filter===a.tool||filter==='Generations'&&!['Uploads','Local edits'].includes(a.tool))&&(a.name+' '+a.tool+' '+(a.tag||'')).toLowerCase().includes(search.toLowerCase())).sort((a,b)=>sort?a.time-b.time:b.time-a.time);
 const group=items.filter(x=>x.root===asset?.root);
 if(asset&&!group.some(x=>x.id===asset.id)){if(asset.id===asset.root)group.push(asset);else group.unshift(asset)}
 if(asset&&!group.some(x=>x.id===asset.root))group.push({...asset,id:asset.root,src:asset.original,name:'Original'});
 async function tagSelected(){
 let updated=items;
 for(const a of items.filter(a=>selected.includes(a.id)))updated=await library(userId,{...a,tag:tag.trim()});
 list(updated);check([]);tagAs('')
 }
 const changes=['Crop','Rotate','Adjust','Resize'].includes(tool);
 function switchMode(k:Mode){if(k===mode&&!gallery)return;crop(undefined);rotate(0);scale(1);phone("Edit");setMode(k);setPreset(tools[k][0]);show(false);play('');attach([]);setTool(k==='Retouch'?'Brush':'Move');split(100);setSettings(defaults);clear()}
 if(!active)return null;
 return <section data-page={page} className={'atelier '+(dark?'night':'')} aria-busy={!!busy}>
 <input hidden multiple accept="image/jpeg,image/png,image/webp" ref={input} type="file" onChange={e=>{void upload(e.target.files);e.target.value=''}}/>
 {fitting&&<RingFit {...fitting} close={()=>fit(undefined)} save={data=>save(data,'Design lock',mode)}/>}
 <div className="phoneRow">
 <select aria-label="Creative mode" disabled={!!busy} value={gallery?'Gallery':mode} onChange={e=>e.target.value==='Gallery'?show(true):switchMode(e.target.value as Mode)}>
 {Object.keys(tools).map(k=><option key={k}>{k}</option>)}<option>Gallery</option></select>
 <button disabled={!!busy} aria-label="Upload photo" onClick={()=>input.current?.click()}><Upload size={18}/></button>
 <button disabled={!!busy} aria-label="Gallery" aria-pressed={gallery} onClick={()=>show(!gallery)}><Images size={18}/></button>
 <button disabled={!ready||gallery||!!busy} className="accent" onClick={()=>{const a=document.createElement('a');a.href=base.current!.toDataURL('image/jpeg',({Low:.72,Medium:.88,High:.98,Auto:.94} as Record<string,number>)[opts.quality]);a.download='RL-Studio.jpg';a.click()}}>Export</button>
 </div>
 <div className="atTop atDesktop">
 {(Object.keys(tools) as Mode[]).map(k=><button key={k} disabled={!!busy} aria-pressed={!gallery&&mode===k} onClick={()=>switchMode(k)}>{k}</button>)}
 <button disabled={!!busy} aria-pressed={gallery} onClick={()=>show(!gallery)}><Images size={16}/> Gallery</button>
 <button aria-pressed={validation} onClick={()=>validate(!validation)}>Validation {validation?'on':'off'}</button>
 <button onClick={()=>theme(!dark)}>{dark?'Light':'Dark'}</button>
 <button className="accent" disabled={!!busy} onClick={()=>input.current?.click()}><Upload size={16}/> Upload</button>
 {src&&src.startsWith('data:')&&<a href={src} download={'RL-Jewels-'+(asset?.id||'photo')+(src.startsWith('data:image/png')?'.png':'.jpg')}><Download size={16}/> Export</a>}
 </div>
 {busy&&<div role="status" className="atLoad">{busy}…</div>}{error&&<p role="alert">{error}</p>}
 {(gallery||busy)&&<div className="atTop"><strong>Session activity</strong>{['All','Done','Running','Failed'].map(x=><button key={x} aria-pressed={x===jobFilter} onClick={()=>jobStatus(x)}>{x}</button>)}<div className="atJobs">{jobs.filter(j=>jobFilter==='All'||j.state===jobFilter).map(j=><p key={j.id}>{j.name} ? {j.state} {j.msg}</p>)}</div></div>}
 {gallery?<><div className="atTop"><input placeholder="Search photo or tag" value={search} onChange={e=>query(e.target.value)}/><select value={filter} onChange={e=>choose(e.target.value)}>{['All','Uploads','Generations','Local edits','Retouch','Try-On','Creative','Fashion'].map(k=><option key={k}>{k}</option>)}</select><button onClick={()=>order(!sort)}>{sort?'Oldest first':'Newest first'}</button><label>From<input type="date" value={from} onChange={e=>since(e.target.value)}/></label><label>To<input type="date" value={to} onChange={e=>until(e.target.value)}/></label>
 <button onClick={()=>check(found.map(x=>x.id))}>Select all</button><button onClick={()=>check([])}>Clear selection</button>
 <input value={tag} maxLength={50} placeholder="Batch tag" onChange={e=>tagAs(e.target.value)}/><button disabled={!!busy||!selected.length||!tag.trim()} onClick={()=>run('Tagging',tagSelected)}>Tag {selected.length}</button>
 <small>Saved in this browser · {found.length} images</small></div>
 <div className="atLibrary">{found.length===0&&<p>No matching images. Upload a photo or change filters.</p>}{found.map(x=><div key={x.id}><label><input type="checkbox" checked={selected.includes(x.id)} onChange={e=>check(e.target.checked?[...selected,x.id]:selected.filter(id=>id!==x.id))}/> {x.tag||'Select'}</label><button onClick={()=>pick(x)}><img loading="lazy" alt="" src={x.src}/>{x.name}<small>{x.tool} · {new Date(x.time).toLocaleDateString()}</small></button></div>)}</div></>:
 <fieldset disabled={!!busy} className="atBody">
 <div className="phoneTools">
 {mode==='Retouch'?<select aria-label="Edit tool" value={tool} onChange={e=>{setTool(e.target.value as Action);split(100);crop(undefined)}}>{Object.keys(actions).map(k=><option key={k}>{k}</option>)}</select>:<select aria-label="Preset" value={preset} onChange={e=>{setPreset(e.target.value);attach([])}}>{tools[mode].map(k=><option key={k}>{k}</option>)}</select>}
 <button onClick={()=>panel('Sources')}>Photos</button>
 <button onClick={()=>theme(!dark)}>{dark?'Light':'Dark'}</button>
 </div>
 <div className="atTools"><h3>{mode==='Retouch'?'Photo editor':mode}</h3>
 <button onClick={()=>input.current?.click()}>{src?'Replace photo':'New photo'}</button>
 {products.some(p=>p.originalPhotoId)&&<select aria-label="Store photos" value="" onChange={e=>{const id=e.target.value;if(id)void run('Opening',async()=>save((await raster(api.photoUrl(id))).toDataURL('image/jpeg',.97),'Store photo','Uploads',true))}}><option value="">Store library</option>{products.filter(p=>p.originalPhotoId).map(p=><option key={p.id} value={p.originalPhotoId!}>{p.cpc} {p.itemType}</option>)}</select>}
 {src&&<img alt="Source" src={src}/>}
 {mode==='Retouch'?(Object.keys(actions) as Action[]).map(k=>{const Icon=actions[k];return <button key={k} aria-pressed={tool===k} onClick={()=>{setTool(k);split(100);crop(undefined)}}><Icon size={16}/>{k}</button>}):tools[mode].map(k=><button key={k} aria-pressed={k===preset} onClick={()=>{setPreset(k);attach([])}}>{k}</button>)}
 {mode!=='Retouch'&&<><label>{mode==='Video'?'More frames':preset==='Set'?'Up to 2 more pieces':'Optional reference'}<input type="file" multiple={mode==='Video'||preset==='Set'} accept="image/jpeg,image/png,image/webp" onChange={e=>{void upload(e.target.files,true);e.target.value=''}}/></label>
 {frames.map((f,i)=><button key={i} onClick={()=>attach(a=>a.filter((_,j)=>i!==j))}><img src={f} alt="" width="36"/>Remove {i+1}</button>)}</>}
 </div>
 <div className="atCenter">
 <div className="atTop">
 {['Brush','Eraser','Object'].includes(tool)&&<><label>{tool==='Object'?'Tolerance':'Brush '+width+' px'}<input type="range" min="2" max={tool==='Object'?100:200} value={tool==='Object'?tolerance:width} onChange={e=>tool==='Object'?sensitivity(+e.target.value):brush(+e.target.value)}/></label>
 {tool==='Object'&&<button onClick={()=>subtract(!remove)}>{remove?'Subtract':'Add'}</button>}
 <button disabled={!masked} onClick={()=>{const last=undo.current.pop();if(last)mask.current!.getContext('2d')!.putImageData(last,0,0);if(!undo.current.length)mark(false)}}><Undo2 size={15}/> Undo</button><button onClick={clear}>Clear</button></>}
 {tool==='Crop'&&'Drag a rectangle on the photo'}
 {tool==='Move'&&'Zoom in and drag to pan'}
 {tool==='Rotate'&&<button onClick={()=>rotate((angle+90)%360)}>Rotate 90°</button>}
 {tool==='Resize'&&<label>Long edge · pixels<input type="number" min={100} max={4096} value={edge} onChange={e=>resize(+e.target.value)}/></label>}
 {tool==='Adjust'&&(Object.keys(defaults) as (keyof typeof defaults)[]).map(k=><label key={k}>{k} {settings[k]}<input type="range" min="0" max="200" value={settings[k]} onChange={e=>setSettings({...settings,[k]:+e.target.value})}/></label>)}
 {changes&&<button className="accent" disabled={!ready} onClick={()=>run('Saving version',edit)}>Apply {tool} · Free</button>}
 </div>
 <div className="atViewport" ref={viewport}>
 {!src&&<button className="atStart" onClick={()=>input.current?.click()}><Upload/>Choose jewellery photos</button>}
 <div hidden={!src} style={{position:'relative',width:zoom*100+'%',height:zoom*100+'%',display:src?'grid':'none',placeItems:'center'}}>
 <div style={{position:'relative',width:ready&&base.current?'min(100%, calc(var(--canvasH) * '+(base.current.width/base.current.height*zoom)+'))':'100%',transform:tool==='Rotate'?'rotate('+angle+'deg)':'none'}}>
 <canvas ref={base} style={{display:'block',width:'100%',filter:tool==='Adjust'?filterCss:'none'}}/>
 <canvas ref={mask} style={{position:'absolute',inset:0,width:'100%',height:'100%',opacity:.51,touchAction:'none',cursor:tool==='Move'?'grab':'crosshair'}} onPointerDown={e=>press(e,true)} onPointerMove={e=>press(e)} onLostPointerCapture={()=>drag.current=[]}/>
 {box&&ready&&base.current&&<div style={{pointerEvents:'none',position:'absolute',border:'2px dashed #008b82',left:box[0]*100/base.current!.width+'%',top:box[1]*100/base.current!.height+'%',width:box[2]*100/base.current!.width+'%',height:box[3]*100/base.current!.height+'%'}}/>}
 {compare<100&&original&&<div style={{position:'absolute',inset:0,overflow:'hidden',background:'white',clipPath:'inset(0 '+compare+'% 0 0)'}}><img src={original} alt="Before" style={{objectFit:'contain',width:'100%',height:'100%'}}/></div>}
 </div></div></div>
 <div className="atTop"><button onClick={()=>split(compare===100?50:100)} disabled={!src}>{compare===100?'Compare':'Output'}</button>
 {compare<100&&<input aria-label="Before and after" type="range" value={compare} onChange={e=>split(+e.target.value)}/>}
 <button onClick={()=>scale(Math.max(1,zoom-.5))}>−</button>{zoom*100}%<button onClick={()=>scale(Math.min(4,zoom+.5))}>+</button><button onClick={()=>scale(1)}>Fit</button>
 {ready&&<small>{base.current?.width} × {base.current?.height} px</small>}</div>
 <div className="atVersions"><strong>Versions</strong>{group.length>1&&<button disabled={asset?.id===asset?.root} onClick={()=>pick(group[Math.min(group.length-1,group.findIndex(x=>x.id===asset?.id)+1)])}>Undo edit</button>}{group.slice().reverse().map((v,i)=><button key={v.id} aria-pressed={v.id===asset?.id} onClick={()=>pick(v)}><img src={v.src} alt=""/>{i?'Edit '+i:'Original'}</button>)}</div>
 </div>
 <aside><div className="atTop"><button aria-pressed={!history} onClick={()=>versions(false)}>Properties</button><button aria-pressed={history} onClick={()=>versions(true)}>History</button></div>
 {history?group.map(v=><button key={v.id} onClick={()=>pick(v)}>{v.name} · {new Date(v.time).toLocaleTimeString()}</button>):<>
 {mode==='Retouch'?<>
 <h3>What to change</h3><textarea maxLength={400} rows={3} placeholder="Describe the selected area…" value={opts.note||''} onChange={e=>set('note',e.target.value)}/>
 <div className="atChips">{['Remove dust','Remove scratches','Polish metal','Remove reflection','Remove putty','Engrave'].map(k=><button key={k} onClick={()=>set('note',((opts.note||'')+' '+k+'.').trim().slice(0,400))}>{k}</button>)}</div>
 <label>Colour <input type="color" onChange={e=>set('note',(opts.note||'')+' Colour '+e.target.value)}/></label>
 <label>Retouch mode<select value={preset} onChange={e=>setPreset(e.target.value)}>{tools.Retouch.map(k=><option key={k}>{k}</option>)}</select></label>
 {toggle('stones','Retouch gemstones')}<small>{masked?'Only the teal area will be edited.':'Brush or select a connected colour region to limit an edit.'}</small></>:<h3>{preset}</h3>}
 {(mode==='Fashion'||(mode==='Try-On'&&preset==='Ring'))&&<>{toggle('designLock','Design lock � original ring')}{opts.designLock==='on'&&<small>Generate a bare hand, then trace and place your ring. Only the model costs credits.</small>}
 {src&&asset?.name==='Model base'&&group.length>1&&<button onClick={()=>fit({background:src,source:group[group.findIndex(a=>a.id===asset.id)+1]?.src||asset.original})}>Resume placement</button>}</>}
 {mode==='Fashion'&&<>{toggle('ringFit','Ring placement')}{(opts.ringFit==='on'||opts.designLock==='on')&&field('hand')}</>}
 {((mode==='Try-On'&&preset==='Ring')||(mode==='Fashion'&&(opts.ringFit==='on'||opts.designLock==='on')))&&<>{field('size')}{field('finger')}</>}
 {mode==='Try-On'&&['Ring','Bracelet','Watch'].includes(preset)&&field('hand')}
 {mode==='Fashion'&&<div style={{padding:12,border:'1px solid #b890584d',borderRadius:12,background:'#b8905812'}}><strong>{preset} / {opts.model}</strong><p style={{fontSize:13,marginTop:6}}>{preset==='Bridal'?'Wedding portrait with warm light and rich textiles.':preset==='Editorial'?'A close portrait with sculpted light and understated styling.':'A candid portrait in soft daylight.'}</p><small>Use a jewellery photo as the source. Add an optional outfit or pose reference on the left.</small></div>}
 {['Try-On','Fashion'].includes(mode)&&<>{field('model')}{toggle('lifestyle','Lifestyle photo')}{toggle('close','Close-up framing')}{toggle('glam','Glamour lighting')}</>}
 {mode==='Video'?<>
 <label>Seconds<input type="number" min="3" max="30" value={seconds} onChange={e=>duration(+e.target.value)}/></label>
 <small>Silent WebM slideshow · Add at least one more frame.</small>
 <button className="accent" disabled={!src||!frames.length||seconds<3||seconds>30} onClick={()=>run('Recording locally',async()=>play(URL.createObjectURL(await clip([src!,...frames],preset==='Vertical reel',seconds))))}>Create video · Free</button>
 {video&&<><video controls src={video}/><a download="RL-Studio.webm" href={video}>Export WebM</a></>}</>:<>
 {mode!=='Retouch'&&field('scene')}{field('ratio')}{field('quality')}
 <small>Quality sets export compression. Verify stone count, colour, scale and placement before use.</small>
 {validation&&warnings.length>0&&<div className="atWarnings" role="status">{warnings.map(x=><p key={x}>{x}</p>)}</div>}
 <button disabled={!ready} onClick={()=>{const a=document.createElement('a');a.download='RL-Studio.jpg';a.href=base.current!.toDataURL('image/jpeg',({Low:.72,Medium:.88,High:.98,Auto:.94} as Record<string,number>)[opts.quality]);a.click()}}>Download JPG</button>
 {mode==='Fashion'&&<small>Compare with the original before use. Check every border stone, prong and gap. Reject any mismatch.</small>}
 {status.reason&&<button type="button" onClick={()=>api.creativeStatus().then(report).catch(()=>report({reason:'AI offline',price:null}))}>Recheck AI access</button>}
 <small>{status.reason||'Estimated ₹'+status.price+' per image'}</small>
 <button className="accent" disabled={!ready||!!status.reason||status.price===null} onClick={()=>run('Generating',generate)}>{status.reason?'AI paused':mode==='Retouch'?'Apply AI edit':opts.designLock==='on'&&(mode==='Fashion'||mode==='Try-On'&&preset==='Ring')?'Generate model base':'Generate photo'}</button>
 </>}</>}
 <button className="phoneValidate" aria-pressed={validation} onClick={()=>validate(!validation)}>Validation {validation?'on':'off'}</button>
 <small>Private drafts on this browser. Nothing is published.</small>
 </aside>
 <div className="phoneDock">{['Edit','Settings','Versions'].map(k=><button key={k} aria-pressed={page===k} onClick={()=>panel(k)}>{k}</button>)}</div>
 </fieldset>}
 </section>
}
