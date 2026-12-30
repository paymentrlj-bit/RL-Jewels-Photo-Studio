// Website catalogue: three product photos, then one worn by a model.
// Each one is approved by a person before the next step opens, and the cost is
// written next to every button that spends money. The server decides what is
// allowed (server/db/catalogueMedia.ts); this screen only shows it.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowLeft, Camera, Check, ChevronRight, Image as ImageIcon, Loader2, Maximize2, RotateCcw, Search } from 'lucide-react';
import { api, ApiError } from '../api';
import type { CatalogueMode, CataloguePiece, CatalogueRow, CatalogueSlot, CatalogueSlotName } from '../types';
import { PhotoViewer, type ViewerPhoto } from '../components/PhotoViewer';
import { FIX_OPTIONS, USE_REAL_PHOTO } from '../../server/catalog/fixes';
import { resolveCategory } from '../../server/catalog/taxonomy';
import { downscaleImage } from '../utils/imagePreflight';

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
  if (p.modelApproved) return 'Complete';
  if (p.toReview) return `${p.toReview} to check`;
  if (p.busy) return 'Being made';
  if (p.needs) return p.needs;
  if (p.approvedPhotos === 3) return 'Photos approved. Model photo is next.';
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
          <h1 className="font-serif text-2xl font-semibold text-stone-900">Website catalogue</h1>
          <p className="text-sm text-stone-600">Pieces you have approved in Review.</p>
        </div>
        <label className="relative w-full sm:w-72">
          <span className="sr-only">Find a piece</span>
          <Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-stone-400" />
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="CPC or item" className="min-h-[44px] w-full rounded-lg border border-stone-300 bg-white pl-9 pr-3 text-sm" />
        </label>
      </div>
      {data && <TestNote mode={data.mode} />}
      <Problem message={error} onClose={() => setError(null)} />
      {!data ? <p className="py-12 text-center text-sm text-stone-500">Loading…</p>
        : data.pieces.length === 0 ? (
          <p className="rounded-xl border border-dashed border-stone-300 bg-white px-4 py-12 text-center text-sm text-stone-600">
            {search ? 'No approved piece matches that.' : 'No approved pieces yet. Approve a piece in Review and it appears here.'}
          </p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data.pieces.map((p) => (
              <li key={p.id}>
                <button type="button" onClick={() => onOpen(p.id)} className="flex w-full items-center gap-3 rounded-xl border border-stone-200 bg-white p-3 text-left hover:border-[#601b31]">
                  <span className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-stone-100">
                    {p.photoId ? <img src={api.photoUrl(p.photoId)} alt="" loading="lazy" className="h-full w-full object-cover" /> : <ImageIcon className="h-5 w-5 text-stone-400" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-stone-900">{p.itemType || 'Piece'}</span>
                    <span className="block truncate text-xs text-stone-500">{p.cpc || 'No CPC'}</span>
                    <span className={`mt-0.5 line-clamp-2 block text-xs font-medium ${p.modelApproved ? 'text-emerald-700' : p.toReview || p.needs ? 'text-amber-800' : 'text-stone-600'}`}>{progressOf(p)}</span>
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
  const [chosen, setChosen] = useState<number | null>(null);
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
  if (!piece) return <section>{back}<Problem message={error} onClose={() => setError(null)} /><p className="py-12 text-center text-sm text-stone-500">Loading…</p></section>;

  const approved = piece.missing.length ? 0 : ANGLES.filter((s) => piece.slots[s].status === 'approved').length;
  const now = piece.anglesApproved && piece.slots.model.status !== 'empty' ? 1 : 0;
  const open = [true, piece.anglesApproved];
  // A step someone was looking at can close under them when a photo is remade.
  const step = chosen !== null && open[chosen] ? chosen : now;
  const stepText = (s: CatalogueSlot, locked: string) =>
    s.status === 'locked' ? locked : s.status === 'approved' ? 'Approved' : s.status === 'ready' ? 'Waiting for your approval'
      : s.status === 'failed' ? 'Did not work' : s.status === 'empty' ? 'Your turn' : 'Being made';
  const steps = [
    { title: '1. Product photos', text: `${approved} of 3 approved`, done: piece.anglesApproved },
    { title: '2. Model photo', text: stepText(piece.slots.model, 'Opens after 3 approvals'), done: piece.modelApproved },
  ];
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
    <section>
      {viewer && <PhotoViewer photos={viewer.photos} startIndex={viewer.start} onClose={() => setViewer(null)} />}
      {back}
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h1 className="font-serif text-2xl font-semibold text-stone-900">{piece.piece.itemType || 'Piece'}</h1>
        <span className="text-sm text-stone-600">
          {[piece.piece.purity, piece.piece.cpc || 'No CPC', piece.piece.size && `Size ${piece.piece.size}`].filter(Boolean).join(' · ')}
        </span>
      </div>

      <ol className="my-4 grid gap-2.5 sm:grid-cols-2">
        {steps.map((s, i) => (
          <li key={s.title}>
            <button
              type="button" disabled={!open[i]} onClick={() => setChosen(i)} aria-current={i === step ? 'step' : undefined}
              className={`w-full rounded-xl border px-3.5 py-3 text-left ${s.done ? 'border-emerald-300 bg-emerald-50' : 'border-stone-300 bg-white'} ${i === step ? 'ring-2 ring-[#601b31]' : ''}`}
            >
              <span className="flex items-center gap-1.5 text-sm font-semibold text-stone-900">{s.title}{s.done && <Check className="h-4 w-4 text-emerald-700" />}</span>
              <span className="block text-xs text-stone-600">{s.text}</span>
            </button>
          </li>
        ))}
      </ol>

      <TestNote mode={piece.mode} />
      <Problem message={error} onClose={() => setError(null)} />
      {piece.held && <Notice>{piece.held} Anything waiting starts by itself afterwards.</Notice>}
      {!piece.aiReady && <Notice>The AI key is not set on the server, so nothing can be made yet.</Notice>}
      {outdated > 0 && (
        <p className="mb-4 text-sm text-stone-600">
          {outdated === 1 ? '1 earlier picture no longer counts' : `${outdated} earlier pictures no longer count`}, because a photo, a detail or an earlier approval changed.
        </p>
      )}

      {step === 0 && <PhotosStep ctx={ctx} approved={approved} onNext={() => setChosen(null)} />}
      {step === 1 && <ModelStep ctx={ctx} onBack={() => setChosen(0)} />}
    </section>
  );
};

const Notice: React.FC<React.PropsWithChildren> = ({ children }) => (
  <p className="mb-4 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /><span>{children}</span></p>
);

// --- step 1 ---------------------------------------------------------------

const PhotosStep: React.FC<{ ctx: Ctx; approved: number; onNext: () => void }> = ({ ctx, approved, onNext }) => {
  const { piece, busy, act } = ctx;
  const toMake = ANGLES.filter((s) => piece.slots[s].status === 'empty');
  const extra = piece.slots.extra;
  const blocked = piece.missing.length > 0;
  const showExtra = extra.status !== 'locked' && !blocked;
  const modelStarted = !['locked', 'empty'].includes(piece.slots.model.status);
  return (
    <>
      {blocked && <Missing ctx={ctx} />}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {ANGLES.map((s) => <PhotoCard key={s} ctx={ctx} slot={piece.slots[s]} />)}
        {showExtra && extra.status !== 'empty' && <PhotoCard ctx={ctx} slot={extra} optional />}
      </div>
      {showExtra && extra.status === 'empty' && toMake.length === 0 && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-stone-300 px-4 py-3 text-sm">
          <span><strong>{extra.label}</strong> <span className="text-stone-600">{statusLine(piece, extra, true)}</span></span>
          <button type="button" className={PLAIN} disabled={busy || !piece.aiReady} onClick={() => void act(() => api.makeCatalogue(piece, ['extra']))}>Make this photo</button>
        </div>
      )}
      {!blocked && piece.usingCloseUp && piece.thirdView.code === piece.closeUp.code && (
        <button type="button" disabled={busy} onClick={() => void act(() => api.chooseThirdView(piece.piece.id, false))} className="mt-3 min-h-[44px] text-sm font-medium text-stone-600 underline">
          Take a real side photo instead of the close-up
        </button>
      )}
      <div className="sticky bottom-0 mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white p-4 shadow-sm">
        {toMake.length > 0 ? (
          <>
            <div className="text-sm">
              <strong>{toMake.length === 3 ? 'Make the 3 product photos' : `${toMake.length} still to make`}</strong>
              <p className="text-stone-600">{price(piece.mode, piece.costInr, toMake.length)}{piece.mode === 'live' && piece.costInr !== null && ' in all'}. Nothing starts until you press the button.</p>
            </div>
            <button type="button" className={MAIN} disabled={busy || blocked || !piece.aiReady} onClick={() => void act(() => api.makeCatalogue(piece, toMake))}>
              Make {toMake.length === 1 ? 'photo' : `${toMake.length} photos`}
            </button>
          </>
        ) : (
          <>
            <div className="text-sm">
              <strong>{approved} of 3 photos approved</strong>
              <p className="text-stone-600">
                {modelStarted ? 'The model photo is already made.' : `Photo worn by a ${piece.model.who} model: ${price(piece.mode, piece.costInr).toLowerCase()}. It starts only when you press the button.`}
              </p>
            </div>
            {!modelStarted && <WhoWears ctx={ctx} />}
            {modelStarted
              ? <button type="button" className={MAIN} onClick={onNext}>See next step</button>
              : <button type="button" className={MAIN} disabled={busy || !piece.anglesApproved || !piece.aiReady} onClick={() => void act(() => api.makeCatalogue(piece, ['model'])).then((ok) => { if (ok) onNext(); })}>Make model photo</button>}
          </>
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

const PhotoCard: React.FC<{ ctx: Ctx; slot: CatalogueSlot; optional?: boolean }> = ({ ctx, slot, optional }) => {
  const [panel, setPanel] = useState<'compare' | 'again' | null>(null);
  useEffect(() => setPanel(null), [slot.id, slot.status]);
  const border = slot.status === 'approved' ? 'border-emerald-500 ring-1 ring-emerald-500' : slot.status === 'failed' ? 'border-red-500 ring-1 ring-red-500' : 'border-stone-200';
  return (
    <article aria-label={slot.label} className={`flex flex-col overflow-hidden rounded-2xl border bg-white ${border}`}>
      <div className="relative aspect-square bg-[#f5f0ea]"><Media ctx={ctx} slot={slot} /></div>
      <div className="flex flex-1 flex-col p-3.5">
        <h2 className="text-base font-semibold text-stone-900">{slot.label}</h2>
        <p className="text-sm text-stone-600">{statusLine(ctx.piece, slot, optional)}</p>
        <Controls ctx={ctx} slot={slot} panel={panel} setPanel={setPanel} />
      </div>
    </article>
  );
};

// --- step 2 ---------------------------------------------------------------

const WHY: Record<CataloguePiece['model']['from'], string> = {
  manager: 'Chosen here.',
  gents: 'This is a gents piece.',
  ladies: 'This is a ladies piece.',
  kids: 'Children are never shown, so an adult woman wears it.',
  not_marked: 'This piece is not marked gents or ladies. Check this first.',
};

/** Shown before the button is pressed, so nobody pays for the wrong model. */
const WhoWears: React.FC<{ ctx: Ctx }> = ({ ctx }) => {
  const { piece, busy, act } = ctx;
  return (
    <fieldset className="text-sm">
      <legend className="font-semibold text-stone-900">Who wears it</legend>
      <div className="mt-1 flex gap-2">
        {(['female', 'male'] as const).map((who) => (
          <button
            key={who} type="button" aria-pressed={piece.model.who === who} disabled={busy}
            onClick={() => { if (piece.model.who !== who) void act(() => api.chooseCatalogueModel(piece.piece.id, who)); }}
            className={`min-h-[44px] rounded-lg border px-4 font-medium ${piece.model.who === who ? 'border-[#601b31] bg-[#601b31] text-white' : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-50'}`}
          >
            {who === 'female' ? 'Female model' : 'Male model'}
          </button>
        ))}
      </div>
      <p className={`mt-1 text-xs ${piece.model.from === 'not_marked' ? 'font-medium text-amber-900' : 'text-stone-600'}`}>{WHY[piece.model.from]}</p>
    </fieldset>
  );
};

const ModelStep: React.FC<{ ctx: Ctx; onBack: () => void }> = ({ ctx, onBack }) => {
  const { piece } = ctx;
  const slot = piece.slots.model;
  const [panel, setPanel] = useState<'compare' | 'again' | null>(null);
  useEffect(() => setPanel(null), [slot.id, slot.status]);
  const item = (piece.piece.itemType || 'piece').toLowerCase();
  const complete = slot.status === 'approved';
  return (
    <div className="grid items-start gap-6 md:grid-cols-2">
      <div className={`relative mx-auto aspect-[3/4] w-full max-w-md overflow-hidden rounded-2xl border bg-[#f5f0ea] ${complete ? 'border-emerald-500 ring-1 ring-emerald-500' : 'border-stone-200'}`}>
        <Media ctx={ctx} slot={slot} />
      </div>
      <div>
        <h2 className="font-serif text-2xl font-semibold text-stone-900">{complete ? 'Piece complete' : `Same ${item}, worn by a ${piece.model.who} model`}</h2>
        <p className="mt-1 text-sm text-stone-600">
          {complete ? `3 product photos and 1 photo worn by a ${piece.model.who} model are approved for this piece.`
            : slot.status === 'empty' ? `An adult ${piece.model.who === 'male' ? 'man' : 'woman'} in modest, plain clothes wears it at its real size. ${price(piece.mode, piece.costInr)}. It starts only when you press the button.`
            : statusLine(piece, slot)}
        </p>
        {slot.photoId && slot.status === 'ready' && (
          <ul className="my-3 text-sm text-stone-800">
            {['Same stone colour and count', 'Same engraving and motifs', 'Correct size on the model', 'Nothing cut off', `Adult ${piece.model.who} model, modestly dressed`]
              .map((t) => <li key={t} className="border-b border-stone-100 py-2">{t}</li>)}
          </ul>
        )}
        {slot.status === 'empty' && <div className="mt-4"><WhoWears ctx={ctx} /></div>}
        <Controls ctx={ctx} slot={slot} panel={panel} setPanel={setPanel} />
        {(slot.photoId || slot.status === 'failed') && panel !== 'again' && (
          <details className="mt-3 text-sm">
            <summary className="flex min-h-[44px] cursor-pointer items-center font-medium text-stone-600 underline">Change the model</summary>
            {slot.photoId && <p className="mb-2 text-xs font-medium text-amber-900">Choosing the other model puts this photo out of date. A new one has to be made and approved.</p>}
            <WhoWears ctx={ctx} />
          </details>
        )}
        <button type="button" onClick={onBack} className="mt-2 block min-h-[44px] text-sm font-medium text-stone-600 underline">Back to product photos</button>
      </div>
    </div>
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

function statusLine(piece: CataloguePiece, slot: CatalogueSlot, optional = false): string {
  switch (slot.status) {
    case 'approved': return 'Approved';
    case 'ready': return 'Compare with the real photo before you approve.';
    case 'waiting': return piece.held ? 'On hold.' : slot.ahead > 0 ? `Waiting. ${slot.ahead} ahead of it.` : 'Starting…';
    case 'working': return slot.stage ? `${slot.stage}…` : 'Being made…';
    case 'failed': return slot.error || 'This did not work.';
    default: return optional ? `Optional fourth photo. ${price(piece.mode, piece.costInr)}.` : 'Not made yet';
  }
}

const Controls: React.FC<{
  ctx: Ctx; slot: CatalogueSlot; panel: 'compare' | 'again' | null; setPanel: (p: 'compare' | 'again' | null) => void;
}> = ({ ctx, slot, panel, setPanel }) => {
  const { piece, busy, act } = ctx;
  const flagged = slot.status === 'ready' && slot.check?.status !== 'passed';
  const make = (issues: string[] = [], note = '') => act(() => api.makeCatalogue(piece, [slot.slot], issues, note));
  const approve = (compared: boolean) => void act(() => api.approveCatalogue(slot.id!, compared));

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
            <button type="button" className={MAIN} disabled={busy} onClick={() => approve(true)}>Yes, approve</button>
            <button type="button" className={PLAIN} onClick={() => setPanel(null)}>Not yet</button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {slot.status === 'ready' && <button type="button" className={MAIN} disabled={busy} onClick={() => (flagged ? setPanel('compare') : approve(false))}>Approve{slot.slot === 'model' ? ' model photo' : ''}</button>}
          {['ready', 'approved', 'failed'].includes(slot.status) && <button type="button" className={PLAIN} disabled={busy || !piece.aiReady} onClick={() => setPanel('again')}>Make again</button>}
          {slot.status === 'empty' && slot.slot === 'model' && (
            <button type="button" className={MAIN} disabled={busy || !piece.aiReady} onClick={() => void make()}>
              Make model photo
            </button>
          )}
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
  // Said before the button is pressed, because undoing it means paying again.
  const resets = slot.status === 'approved' && ANGLES.includes(slot.slot) && piece.slots.model.photoId;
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
      {resets && <p className="text-xs font-medium text-amber-900">The model photo will have to be made and approved again.</p>}
      <p className="text-xs text-stone-600">{price(piece.mode, piece.costInr)}. Made {slot.tries} of {piece.maxTries} times.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={MAIN} disabled={busy || (slot.status !== 'failed' && !selected.length && !note.trim())} onClick={() => void onSend(selected, note)}>Make again</button>
        <button type="button" className={PLAIN} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
};
