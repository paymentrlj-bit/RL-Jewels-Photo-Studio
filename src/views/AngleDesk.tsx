import React,{useState} from 'react';
type View={label:string,source?:string,result?:string,approved?:boolean,download?:boolean,review?:React.ReactNode,guide:string};
export function AngleDesk({views,title,onPick,disabled=false}:{views:View[],title:string,onPick:(i:number,f:File)=>void,disabled?:boolean}){
 const [i,select]=useState(0),[split,move]=useState(50),[zoom,setZoom]=useState(1);
 const [grid,showGrid]=useState(false);
 function open(j:number){select(j);move(50);setZoom(1);focusAt('50% 50%');showGrid(false)}
 const v=views[i],compare=v.source&&v.result;
 const [origin,focusAt]=useState('50% 50%');
 const photo:React.CSSProperties={width:'100%',height:'100%',transformOrigin:origin,objectFit:'contain',position:'absolute',inset:0,background:'white',transform:'scale('+zoom+')'};
 return <section className="angleDesk">
 <style>{`
 .angleDesk{background:white;color:#28231f;border:1px solid #ddd6cd;border-radius:20px;overflow:hidden;margin-bottom:22px;font:15px/1.5 system-ui;text-align:left}
 .angleDesk header{background:#52182d;color:white;padding:17px 24px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}
 .angleDesk main{display:grid;grid-template-columns:minmax(0,1fr) minmax(240px,30%)}
 .angleDesk aside{padding:20px;background:#faf8f4}
 .angleDesk button,.angleDesk label,.angleDesk a{cursor:pointer;font:inherit;color:inherit;padding:10px;border:1px solid #ded7ce;background:white;border-radius:10px;display:inline-flex;align-items:center;gap:12px}
 .angleDesk button[aria-pressed=true]{border-color:#14665f;background:#e9f5f2;color:#14544e}
 .angleDesk small{display:block;color:#69625c;font-size:13px}
 .angleDesk input{accent-color:#14665f}
 @media(max-width:680px){.angleDesk main{display:block}.angleDesk aside{padding:12px}}
 `}</style>
 <header><strong>Catalogue Studio &nbsp; / &nbsp; {title}</strong><div className="viewModes"><button type="button" aria-pressed={!grid} onClick={()=>showGrid(false)}>Detail</button><button type="button" aria-pressed={grid} onClick={()=>showGrid(true)}>All 3 views</button></div></header>
 <main><div style={{padding:16}}>
 {grid?<div className="angleGallery">{views.map((x,j)=><button type="button" key={j} onClick={()=>open(j)}>
 {x.result||x.source?<img src={x.result||x.source} alt={x.label}/>:<span>0{j+1}</span>}
 <b>{x.label}</b><small>{x.approved?'Approved':x.result?'Review photo':x.source?'Reference':'Awaiting photo'}</small></button>)}</div>:<>
 <div onPointerMove={e=>{if(zoom===1)return;const b=e.currentTarget.getBoundingClientRect();focusAt((e.clientX-b.left)*100/b.width+'% '+(e.clientY-b.top)*100/b.height+'%')}} style={{touchAction:zoom>1?'none':'auto',position:'relative',height:'clamp(275px,49vh,630px)',overflow:'hidden'}}>
 {v.result&&<img key={v.label} decoding="async" draggable={false} style={photo} src={v.result} alt="Catalogue result"/>}
 {v.source&&<div style={{position:'absolute',inset:0,clipPath:compare?'inset(0 '+(100-split)+'% 0 0)':undefined}}><img key={v.label} decoding="async" draggable={false} style={photo} src={v.source} alt="Original jewellery"/></div>}
 {compare&&<div style={{position:'absolute',height:'100%',left:split+'%',borderLeft:'2px solid #14665f'}}/>}
 {!v.result&&!v.source&&<div style={{padding:'15% 8%',textAlign:'center'}}><b>{v.label}</b><p>{v.guide}</p>Photograph this view before checking the design.</div>}
 </div>
 {compare&&<div style={{display:'flex',gap:10}}>Original<input style={{flex:1,minWidth:0}} aria-label="Compare original and result" type="range" value={split} onChange={e=>move(+e.target.value)}/>Result</div>}
 <div style={{display:'flex',alignItems:'center',gap:8,flexWrap:'wrap',marginTop:12}}>
 <b style={{marginRight:'auto'}}>{v.label} · {compare?'Compare':v.source?'Original':v.result?'Result':'Awaiting photo'}</b>
 {[1,2,3].map(n=><button key={n} aria-pressed={zoom===n} onClick={()=>setZoom(n)}>{n}×</button>)}</div>
 </>}
 </div><aside><small>CAMERA ANGLES</small>
 {views.map((x,j)=><button key={j} style={{width:'100%',textAlign:'left',marginTop:10}} aria-pressed={i===j} onClick={()=>open(j)}>
 {x.result||x.source?<img width="54" height="64" style={{objectFit:'contain'}} src={x.result||x.source} alt=""/>:<span style={{width:54,textAlign:'center'}}>0{j+1}</span>}
 <span><b>{x.label}</b><small>{x.approved?'Approved':x.result?'Check details':x.source?'Source added':'Add reference'}</small></span></button>)}
 {!grid&&v.review&&<div className="deskActions">{v.review}</div>}
 <p>{grid?'Select a photo to inspect its details and review it.':v.guide}</p>
 {!grid&&!disabled&&<label>＋ Camera or upload<input style={{position:"absolute",width:1,opacity:0}} type="file" accept="image/*" onChange={e=>{const f=e.target.files?.[0];if(f)onPick(i,f);e.target.value=''}}/></label>}
 {!grid&&v.download&&v.result&&<a download={('RL-'+title+'-'+v.label).replace(/[^a-z0-9-]/gi,'-')+'.jpg'} href={v.result}>Download website JPG</a>}
 <p><small>Check every stone, link, edge and drop against the real piece. Keep the original metal and finish.</small></p>
 </aside></main></section>
}
