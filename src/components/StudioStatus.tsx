import type { QueueDepth } from '../types';

export function StudioStatus({queue, review, issues, status, onReview}: {
  queue: QueueDepth; review: number; issues: number; status: string; onReview?: () => void;
}) {
  return <section aria-label="Studio activity" className="mb-5 rounded-2xl bg-gradient-to-br from-[#601b31] to-[#2d101e] p-4 text-left text-white shadow-sm sm:p-5">
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-serif text-2xl">Studio activity</h2>
      <span role="status" className="rounded-full bg-white/10 px-3 py-1 text-xs text-amber-100">{status}</span>
    </div>
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {([['Waiting',queue.queued],['Processing',queue.running],['To review',review],['Needs attention',issues]] as const).map(([label,count]) =>
        <div key={label} className="rounded-xl bg-black/15 px-3 py-2">
          <dt className="text-xs text-stone-200">{label}</dt>
          <dd className="text-2xl font-medium tabular-nums text-amber-100">{count}</dd>
        </div>)}
    </dl>
    {onReview && <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-stone-200">Review counts cover the latest 200 items.</span>
      <button type="button" onClick={onReview} className="min-h-11 rounded-lg bg-amber-100 px-4 text-sm font-medium text-stone-900 hover:bg-white">Open review</button>
    </div>}
  </section>;
}
