// Website catalogue: three product angle photos per piece.
// Each photo is approved by a person before the piece is complete, and the cost
// is written next to every button that spends money. The server decides what is
// allowed (server/db/catalogueMedia.ts); this screen only shows it.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Camera, Check, ChevronRight, Image as ImageIcon, Loader2, Maximize2, RotateCcw, Search } from 'lucide-react';
import { api, ApiError } from '../api';
import type { CatalogueMode, CataloguePiece, CatalogueRow, CatalogueSlot, CatalogueSlotName } from '../types';
import { PhotoViewer, type ViewerPhoto } from '../components/PhotoViewer';
import { FIX_OPTIONS, USE_REAL_PHOTO } from '../../server/catalog/fixes';
import { resolveCategory } from '../../server/catalog/taxonomy';
import { downscaleImage } from '../utils/imagePreflight';

import { AngleDesk } from './AngleDesk';
import { catalogueViewsFor } from '../../server/catalog/catalogueViews';

function PhotoSkeleton(){
 return <div className="studioSkeleton" role="status" aria-label="Loading catalogue"><i/><i/><i/></div>
}
const POLL_MS = 3000;
const ANGLES: CatalogueSlotName[] = ['angle1', 'angle2', 'angle3'];
const MAIN = 'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg bg-[#601b31] px-4 py-2 text-sm font-semibold text-white hover:bg-[#4a1526] disabled:cursor-not-allowed disabled:bg-stone-200 disabled:text-stone-500';
const PLAIN = 'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-stone-300 bg-white px-4 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-50 disabled:opacity-50';

/** Polls while the tab is in view. An older answer never replaces a newer one. */
function usePolled<T>(load: () => Promise<T>, onError: (message: string) => void): [T | null, (value: T) => void] {
  const [value, setValue] = useState<T | null>(null);
  const turn = useRef(0);
  useEffect(() => {
    let timer = 0;
    let stopped = false;
    const run = async () => {
      window.clearTimeout(timer);
      if (stopped || document.hidden) return;
      const mine = ++turn.current;
      try {
        const next = await load();
        if (!stopped && mine === turn.current) setValue((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
      } catch (err) {
        if (!stopped && err instanceof ApiError && err.status !== 401 && err.code !== 'MAINTENANCE') onError(err.message);
      }
      window.clearTimeout(timer);
      if (!stopped) timer = window.setTimeout(run, POLL_MS);
    };
    void run();
    document.addEventListener('visibilitychange', run);
    return () => { stopped = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', run); };
  }, [load, onError]);
  const put = useCallback((next: T) => { turn.current++; setValue(next); }, []);
  return [value, put];
}

const Problem: React.FC<{ message: string | null; onClose: () => void }> = ({ message, onClose }) => message ? (
  <div role="alert" className="mb-4 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
    <AlertTriangle className="h-4 w-4 shrink-0" /><span className="flex-1">{message}</span>
    <button type="button" onClick={onClose} className="min-h-[44px] px-2 font-medium">Close</button>
  </div>
) : null;

const TestNote: React.FC<{ mode: CatalogueMode }> = ({ mode }) => mode === 'test' ? (
  <p className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-950">
    <strong>Test mode.</strong> Pictures here are stand-ins made on this computer, not AI photos. Nothing is charged.
  </p>
) : null;

export const CatalogueView: React.FC = () => {
  const [openId, setOpenId] = useState<string | null>(null);
  return openId ? <Piece key={openId} id={openId} onBack={() => setOpenId(null)} /> : <PieceList onOpen={setOpenId} />;
};

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

function progressOf(p: CatalogueRow): string {
  if (p.complete) return 'Complete';
  if (p.toReview) return `${p.toReview} to check`;
  if (p.busy) return 'Being made';
  if (p.needs) return p.needs;
  return `${p.approvedPhotos} of 3 photos approved`;
}

const PieceList: React.FC<{ onOpen: (id: string) => void }> = ({ onOpen }) => {
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(typed.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [typed]);
  const load = useCallback(() => api.cataloguePieces(search), [search]);
  const [data] = usePolled(load, setError);

  return (
    <section>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-serif text-2xl font-semibold text-stone-900">Your collection</h1>
          <p className="text-sm text-stone-600">Approve the piece in Review to generate all three views.</p>
        </div>
        <label className="relative w-full sm:w-72">
          <span className="sr-only">Find a piece</span>
          <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-stone-400" />
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="CPC or item" className="min-h-[44px] w-full rounded-lg border border-stone-300 bg-white pl-9 pr-3 text-sm" />
        </label>
      </div>
      {data && <TestNote mode={data.mode} />}
      <Problem message={error} onClose={() => setError(null)} />
      {!data ? <PhotoSkeleton/>
        : data.pieces.length === 0 ? (
          <p className="rounded-xl border border-dashed border-stone-300 bg-white px-4 py-12 text-center text-sm text-stone-600">
            {search ? 'No approved piece matches that.' : 'No approved pieces yet. Approve a piece in Review and it appears here.'}
          </p>
        ) : (
          <ul className="studioGrid grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {data.pieces.map((p) => (
              <li key={p.id}>
                <button type="button" onClick={() => onOpen(p.id)} className="flex w-full items-center gap-3 rounded-xl border border-stone-200 bg-white p-3 text-left hover:border-[#601b31]">
                  <span className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-stone-100">
                    {p.photoId ? <img src={api.photoUrl(p.photoId)} alt="" loading="lazy" className="h-full w-full object-cover" /> : <ImageIcon className="h-5 w-5 text-stone-400" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-stone-900">{p.itemType || 'Piece'}</span>
                    <span className="block truncate text-xs text-stone-500">{p.cpc || 'No CPC'}</span>
                    <span className={`mt-0.5 line-clamp-2 block text-xs font-medium ${p.complete ? 'text-emerald-700' : p.toReview || p.needs ? 'text-amber-800' : 'text-stone-600'}`}>{progressOf(p)}</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-stone-400" />
                </button>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
};

// ---------------------------------------------------------------------------
// One piece
// ---------------------------------------------------------------------------

/** "Free" in test mode, "about ₹4.3" with a price, and an honest line without one. */
function price(mode: CatalogueMode, each: number | null, count = 1): string {
  if (mode === 'test') return 'Free in test mode';
  return each === null ? 'Price not known yet' : `About ₹${Math.round(each * count * 10) / 10}`;
}

interface Ctx {
  piece: CataloguePiece;
  busy: boolean;
  act: (work: () => Promise<{ catalogue: CataloguePiece }>) => Promise<boolean>;
  fail: (message: string) => void;
  view: (slot: CatalogueSlot) => void;
}

const Piece: React.FC<{ id: string; onBack: () => void }> = ({ id, onBack }) => {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<{ photos: ViewerPhoto[]; start: number } | null>(null);
  const load = useCallback(async () => (await api.catalogue(id)).catalogue, [id]);
  const [piece, setPiece] = usePolled(load, setError);

  const act: Ctx['act'] = async (work) => {
    setBusy(true);
    setError(null);
    try {
      setPiece((await work()).catalogue);
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That did not go through. Check the connection and try again.');
      // The refusal usually means this screen is behind: show what is true now.
      load().then(setPiece).catch(() => undefined);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const back = <button type="button" onClick={onBack} className="mb-3 inline-flex min-h-[44px] items-center gap-1.5 text-sm font-medium text-stone-600 hover:text-stone-900"><ArrowLeft className="h-4 w-4" /> All pieces</button>;
  if (!piece) return <section>{back}<Problem message={error} onClose={() => setError(null)} /><PhotoSkeleton/></section>;

  const approved = piece.missing.length ? 0 : ANGLES.filter((s) => piece.slots[s].status === 'approved').length;
  const view = (slot: CatalogueSlot) => {
    const photos: ViewerPhoto[] = [];
    if (piece.originalPhotoId) photos.push({ label: 'Real photo', url: api.photoUrl(piece.originalPhotoId) });
    piece.references.forEach((r, i) => photos.push({ label: `Real photo ${i + 2}`, url: api.photoUrl(r.photoId) }));
    if (slot.photoId) photos.push({ label: slot.label, url: api.photoUrl(slot.photoId) });
    setViewer({ photos, start: photos.length - 1 });
  };
  const ctx: Ctx = { piece, busy, act, fail: setError, view };
  const outdated = Object.values(piece.slots).reduce((n, s) => n + s.outdated, 0);

  return (
    <section className="studioPiece">
      {viewer && <PhotoViewer photos={viewer.photos} startIndex={viewer.start} onClose={() => setViewer(null)} />}
      <div className="studioPieceHead">
        {back}
        <h1>{piece.piece.itemType || 'Piece'}</h1>
        <span>{[piece.piece.cpc || 'No CPC',piece.piece.purity,piece.piece.size && 'Size '+piece.piece.size].filter(Boolean).join(' · ')}</span>
        <strong>{piece.complete ? 'Piece complete' : approved+' of 3 approved'}</strong>
      </div>
      <ol className="studioSteps" aria-label="Catalogue progress">
        {['First photo','Remaining angles','Website files'].map((label,i)=>{
          const stage=piece.complete?3:piece.slots.angle1.status==='approved'?1:0;
          return <li key={label} aria-current={stage===i?'step':undefined} data-done={stage>i}><b>{stage>i?'✓':'0'+(i+1)}</b>{label}</li>
        })}
      </ol>
      <TestNote mode={piece.mode} />
      <Problem message={error} onClose={() => setError(null)} />
      {piece.held && <Notice>{piece.held} Anything waiting starts by itself afterwards.</Notice>}
      {!piece.aiReady && <Notice>The AI key is not set on the server, so nothing can be made yet.</Notice>}
      {outdated > 0 && (
        <p className="mb-4 text-sm text-stone-600">
          {outdated === 1 ? '1 earlier picture no longer counts' : `${outdated} earlier pictures no longer count`}, because a photo or a detail changed.
        </p>
      )}

      <PhotosStep ctx={ctx} approved={approved} />
    </section>
  );
};

const Notice: React.FC<React.PropsWithChildren> = ({ children }) => (
  <p className="mb-4 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>{children}</span></p>
);

// --- product photos -------------------------------------------------------

const PhotosStep: React.FC<{ ctx: Ctx; approved: number }> = ({ ctx, approved }) => {
  const { piece, busy, act } = ctx;
  const toMake = ANGLES.filter((s) => piece.slots[s].status === 'empty');
  const plan = catalogueViewsFor(piece.piece.itemType, piece.thirdView.code);
  const blocked = piece.missing.length > 0;
  return (
    <>
      <AngleDesk key={piece.piece.id} title={[piece.piece.cpc,piece.piece.itemType,piece.piece.purity,piece.piece.size].filter(Boolean).join(' · ')}
        disabled={busy || ANGLES.some(k => ['waiting','working'].includes(piece.slots[k].status))}
        views={ANGLES.map((k,i)=>{
          const slot=piece.slots[k];
          const ref=[...piece.references].reverse().find(r=>r.view===plan[k].code)?.photoId || (i===0 ? piece.originalPhotoId : null);
          return {label:slot.label,guide:plan[k].instruction,source:ref?api.photoUrl(ref):undefined,result:slot.photoId?api.photoUrl(slot.photoId):undefined,approved:slot.status==='approved',download:piece.complete && slot.status==='approved' && !slot.isTest,review:slot.status==='ready'?<DeskReview key={slot.id} ctx={ctx} slot={slot}/>:undefined};
        })}
        onPick={(i,file)=>{
          if(ANGLES.some(k=>piece.slots[k].photoId) && !window.confirm('Adding a reference resets the current pictures and approvals. Continue?')) return;
          const reader=new FileReader();
          reader.onerror=()=>ctx.fail('Cannot read this photo.');
          reader.onload=()=>void act(async()=>api.addCatalogueReference(piece.piece.id,plan[ANGLES[i]].code,{imageBase64:await downscaleImage(String(reader.result),2200,0.92)}));
          reader.readAsDataURL(file);
        }}/>
      {blocked && <Missing ctx={ctx} />}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {ANGLES.map((s) => <PhotoCard key={s} ctx={ctx} slot={piece.slots[s]} />)}
      </div>
      {!blocked && piece.usingCloseUp && piece.thirdView.code === piece.closeUp.code && (
        <button type="button" disabled={busy} onClick={() => void act(() => api.chooseThirdView(piece.piece.id, false))} className="mt-3 min-h-[44px] text-sm font-medium text-stone-600 underline">
          Take a real side photo instead of the close-up
        </button>
      )}
      <div className={`sticky bottom-0 mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 shadow-sm ${piece.complete ? 'border-emerald-300 bg-emerald-50' : 'border-stone-200 bg-white'}`}>
        {toMake.length > 0 ? (
          <>
            <div className="text-sm">
              <strong>{`${toMake.length} still to make`}</strong>
              <p className="text-stone-600">{price(piece.mode, piece.costInr, toMake.length)}{piece.mode === 'live' && piece.costInr !== null && ' in all'}. Nothing starts until you press the button.</p>
            </div>
            <button type="button" className={MAIN} disabled={busy || blocked || !piece.aiReady} onClick={() => void act(() => api.makeCatalogue(piece, toMake))}>
              Make {toMake.length === 1 ? 'photo' : `${toMake.length} photos`}
            </button>
          </>
        ) : piece.complete ? (
          <div className="flex items-center gap-2 text-sm text-emerald-900">
            <Check className="h-5 w-5 shrink-0 text-emerald-700" />
            <div>
              <strong>Piece complete</strong>
              <p className="text-emerald-800">All 3 product photos are approved for this piece.</p>
            </div>
          </div>
        ) : (
          <div className="text-sm">
            <strong>{approved} of 3 photos approved</strong>
            <p className="text-stone-600">Check each finished view before approving its website file.</p>
          </div>
        )}
      </div>
    </>
  );
};

const Missing: React.FC<{ ctx: Ctx }> = ({ ctx }) => {
  const { piece, busy, act, fail } = ctx;
  const [size, setSize] = useState('');
  const input = useRef<HTMLInputElement | null>(null);
  const id = piece.piece.id;
  const code = piece.thirdView.code;
  const pick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => fail('That photo could not be opened.');
    reader.onload = () => void act(async () => api.addCatalogueReference(id, code, { imageBase64: await downscaleImage(String(reader.result), 2200, 0.92) }));
    reader.readAsDataURL(file);
  };
  return (
    <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4">
      <h2 className="text-sm font-semibold text-amber-950">Needed before anything is made</h2>
      <ul className="mt-2 space-y-4">
        {piece.missing.map((m) => (
          <li key={m.code} className="text-sm text-amber-950">
            <p>{m.message}</p>
            {m.code === 'size' && (
              <form className="mt-2 flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void act(async () => { await api.updateProduct(id, { size: size.trim() }); return api.catalogue(id); }); }}>
                <label className="sr-only" htmlFor="catalogue-size">Real size</label>
                <input id="catalogue-size" value={size} onChange={(e) => setSize(e.target.value)} maxLength={40} placeholder="e.g. 14, 18 inch or 32 mm" className="min-h-[44px] w-56 rounded-lg border border-stone-300 bg-white px-3" />
                <button type="submit" className={MAIN} disabled={busy || !/\d/.test(size)}>Save size</button>
              </form>
            )}
            {m.code === 'reference' && (
              <>
                <p className="text-amber-900">The AI must not guess a side it has not seen.</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button type="button" className={MAIN} disabled={busy} onClick={() => input.current?.click()}><Camera className="h-4 w-4" /> Add this photo</button>
                  <input ref={input} type="file" accept="image/*" capture="environment" className="hidden" onChange={pick} />
                  <button type="button" className={PLAIN} disabled={busy} onClick={() => void act(() => api.chooseThirdView(id, true))}>Use a close-up instead</button>
                </div>
                {piece.references.length > 0 && (
                  <div className="mt-3">
                    <p className="text-xs font-medium">Or tap a photo you already took, if it shows this side:</p>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      {piece.references.map((r, i) => (
                        <button key={r.photoId} type="button" disabled={busy} aria-label={`Extra photo ${i + 1} shows this side`} onClick={() => void act(() => api.addCatalogueReference(id, code, { photoId: r.photoId }))} className="h-20 w-20 overflow-hidden rounded-lg border-2 border-white hover:border-[#601b31]">
                          <img src={api.photoUrl(r.photoId)} alt="" className="h-full w-full object-cover" />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
};

const PhotoCard: React.FC<{ ctx: Ctx; slot: CatalogueSlot }> = ({ ctx, slot }) => {
  const [panel, setPanel] = useState<'compare' | 'again' | null>(null);
  useEffect(() => setPanel(null), [slot.id, slot.status]);
  const border = slot.status === 'approved' ? 'border-emerald-500 ring-1 ring-emerald-500' : slot.status === 'failed' ? 'border-red-500 ring-1 ring-red-500' : 'border-stone-200';
  return (
    <article aria-label={slot.label} className={`flex flex-col overflow-hidden rounded-2xl border bg-white ${border}`}>
      <div className="relative aspect-square bg-[#f5f0ea]"><Media ctx={ctx} slot={slot} /></div>
      <div className="flex flex-1 flex-col p-3.5">
        <h2 className="text-base font-semibold text-stone-900">{slot.label}</h2>
        <p className="text-sm text-stone-600">{statusLine(ctx.piece, slot)}</p>
        <Controls ctx={ctx} slot={slot} panel={panel} setPanel={setPanel} />
      </div>
    </article>
  );
};

// --- shared ---------------------------------------------------------------

const Media: React.FC<{ ctx: Ctx; slot: CatalogueSlot }> = ({ ctx, slot }) => {
  if (slot.photoId) {
    return (
      <button type="button" onClick={() => ctx.view(slot)} aria-label={`Open ${slot.label} large, next to the real photo`} className="block h-full w-full">
        <img src={api.photoUrl(slot.photoId)} alt={slot.label} className="h-full w-full object-contain" />
        <span className="absolute bottom-2.5 right-2.5 rounded-md bg-white/90 p-1.5 text-stone-700"><Maximize2 className="h-4 w-4" /></span>
      </button>
    );
  }
  const working = slot.status === 'waiting' || slot.status === 'working';
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-stone-500">
      {working ? <Loader2 className="h-8 w-8 animate-spin motion-reduce:animate-none" /> : slot.status === 'failed' ? <AlertTriangle className="h-8 w-8 text-red-600" /> : <ImageIcon className="h-8 w-8" />}
    </div>
  );
};

function statusLine(piece: CataloguePiece, slot: CatalogueSlot): string {
  switch (slot.status) {
    case 'approved': return 'Approved';
    case 'ready': return 'Compare with the real photo before you approve.';
    case 'waiting': return piece.held ? 'On hold.' : slot.ahead > 0 ? `Waiting. ${slot.ahead} ahead of it.` : 'Starting…';
    case 'working': return slot.stage ? `${slot.stage}…` : 'Being made…';
    case 'failed': return slot.error || 'This did not work.';
    default: return 'Not made yet';
  }
}

function DeskReview({ctx,slot}:{ctx:Ctx;slot:CatalogueSlot}){
  const [panel,setPanel]=useState<'compare'|'again'|null>(null);
  return <Controls ctx={ctx} slot={slot} panel={panel} setPanel={setPanel}/>;
}

const Controls: React.FC<{
  ctx: Ctx; slot: CatalogueSlot; panel: 'compare' | 'again' | null; setPanel: (p: 'compare' | 'again' | null) => void;
}> = ({ ctx, slot, panel, setPanel }) => {
  const { piece, busy, act } = ctx;
  const flagged = slot.status === 'ready' && slot.check?.status !== 'passed';
  const make = (issues: string[] = [], note = '') => act(() => api.makeCatalogue(piece, [slot.slot], issues, note));
  const remaining = ANGLES.filter(s => s !== 'angle1' && piece.slots[s].status === 'empty');
  const startRemaining = slot.slot === 'angle1' && remaining.length > 0;
  const approveLabel = startRemaining ? `Approve & make ${remaining.length} more${piece.costInr == null ? '' : ' (~?' + (remaining.length * piece.costInr).toFixed(2) + ')'}` : 'Approve';
  const approve = (compared: boolean) => void act(async () => {
    const approved = await api.approveCatalogue(slot.id!, compared);
    if (!startRemaining) return approved;
    const pending = remaining.filter(s => approved.catalogue.slots[s].status === 'empty');
    return pending.length ? api.makeCatalogue(approved.catalogue, pending) : approved;
  });

  if (slot.status === 'empty' && slot.slot !== 'angle1' && piece.slots.angle1.status !== 'approved') return <p className="mt-3 text-sm text-stone-600">Locked until photo 1 is approved</p>;
  if (panel === 'again') return <AgainPanel ctx={ctx} slot={slot} onSend={make} onCancel={() => setPanel(null)} />;
  return (
    <div className="mt-auto pt-3">
      {slot.status === 'ready' && slot.check?.status === 'flagged' && (
        <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950">
          <p className="font-semibold">The check found a difference:</p>
          <ul className="list-disc pl-4">{slot.check.problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
      {slot.status === 'ready' && slot.check?.status === 'unchecked' && <p className="mb-3 text-xs text-amber-900">{slot.check.problems.join(' ')}</p>}
      {slot.status === 'ready' && Boolean(slot.check?.unseen.length) && <p className="mb-3 text-xs text-stone-600">Could not be compared: {slot.check!.unseen.join(', ')}.</p>}
      {panel === 'compare' ? (
        <div className="rounded-lg border border-stone-300 p-3">
          <p className="text-sm font-medium text-stone-900">Does it match the real piece exactly?</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className={PLAIN} onClick={() => ctx.view(slot)}>Compare</button>
            <button type="button" className={MAIN} disabled={busy} onClick={() => approve(true)}>{approveLabel}</button>
            <button type="button" className={PLAIN} onClick={() => setPanel(null)}>Not yet</button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {slot.status === 'ready' && <button type="button" className={MAIN} disabled={busy} onClick={() => (flagged ? setPanel('compare') : approve(false))}>{approveLabel}</button>}
          {['ready', 'approved', 'failed'].includes(slot.status) && <button type="button" className={PLAIN} disabled={busy || !piece.aiReady} onClick={() => setPanel('again')}>Make again</button>}
          {slot.canGoBack && <button type="button" className={PLAIN} disabled={busy} onClick={() => void act(() => api.catalogueGoBack(slot.id!))}><RotateCcw className="h-4 w-4" /> Use the earlier one</button>}
        </div>
      )}
    </div>
  );
};

const AgainPanel: React.FC<{ ctx: Ctx; slot: CatalogueSlot; onSend: (issues: string[], note: string) => Promise<boolean>; onCancel: () => void }> = ({ ctx, slot, onSend, onCancel }) => {
  const { piece, busy } = ctx;
  const [selected, setSelected] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const options = useMemo(() => {
    const type = piece.piece.itemType;
    const blackBeads = resolveCategory(type)?.type === 'Mangalsutra' || /\b(pote|pbb)\b/i.test(type);
    return FIX_OPTIONS.filter((o) => o.code !== USE_REAL_PHOTO && (o.code !== 'black_beads' || blackBeads));
  }, [piece.piece.itemType]);
  return (
    <div className="mt-3 space-y-3 border-t border-stone-100 pt-3">
      <p className="text-sm font-medium text-stone-900">What is wrong with it?</p>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => {
          const on = selected.includes(o.code);
          return <button key={o.code} type="button" aria-pressed={on} onClick={() => setSelected(on ? selected.filter((c) => c !== o.code) : [...selected, o.code])} className={`min-h-[44px] rounded-full border px-3 text-xs font-medium ${on ? 'border-[#601b31] bg-[#601b31] text-white' : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-50'}`}>{o.label}</button>;
        })}
      </div>
      <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} aria-label="Anything else" placeholder="e.g. there are 7 drops, not 5" className="min-h-[44px] w-full rounded-lg border border-stone-300 px-3 text-sm" />
      <p className="text-xs text-stone-600">{price(piece.mode, piece.costInr)}. Made {slot.tries} of {piece.maxTries} times.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={MAIN} disabled={busy || (slot.status !== 'failed' && !selected.length && !note.trim())} onClick={() => void onSend(selected, note)}>Make again</button>
        <button type="button" className={PLAIN} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
};
