import { StudioStatus } from './components/StudioStatus';
import { useCallback, useEffect, useRef, useState } from 'react';
import {CreativeStudio} from './views/CreativeStudio';
import { WandSparkles, Camera, ClipboardCheck, PackageOpen, Settings, Share2, Archive, LogOut, KeyRound, Wrench, WifiOff, Globe, AlertTriangle, RefreshCw, Moon, Sun } from 'lucide-react';
import { api, ApiError, setMaintenanceHandler, setUnauthorizedHandler } from './api';
import type { Batch, BlockingIssue, HealthFeatures, Product, QueueDepth, SessionUser } from './types';
import { ShootView } from './views/ShootView';
import { ReviewView } from './views/ReviewView';
import { CatalogueView } from './views/CatalogueView';
import { ExportView } from './views/ExportView';
import { ShareView } from './views/ShareView';
import { ArchiveView } from './views/ArchiveView';
import { AdminView } from './views/AdminView';
import { LoginView } from './views/LoginView';
import { BrandLogo } from './components/BrandLogo';
import { MaintenanceScreen } from './components/MaintenanceScreen';
import { ChangePasswordDialog } from './components/ChangePasswordDialog';
import { useNetworkStatus } from './utils/useNetworkStatus';

type Tab = 'creative' | 'shoot' | 'review' | 'catalogue' | 'share' | 'archive' | 'export' | 'admin';

// How often the queue and product lists refresh. Three seconds is frequent
// enough that a finished photo appears while the staff member is still
// looking at the screen, and light enough that a day of polling is nothing.
const POLL_MS = 3000;

// Turns a bare https://... inside a plain-text message into a tappable link,
// for the rare error messages (like the AI billing one) that carry the exact
// page to fix them on.
function linkify(text: string): React.ReactNode {
  const parts = text.split(/(https?:\/\/\S+)/g);
  return parts.map((part, i) => {
    if (!/^https?:\/\//.test(part)) return part;
    // Strip trailing punctuation (a comma, a period ending the sentence) that
    // the greedy \S+ swept up but isn't part of the actual URL.
    const trail = part.match(/[),.]+$/)?.[0] ?? '';
    const url = trail ? part.slice(0, -trail.length) : part;
    return (
      <span key={i}>
        <a href={url} target="_blank" rel="noreferrer" className="underline">{url}</a>{trail}
      </span>
    );
  });
}

// How often an open tab checks whether the server has a newer build. Staff
// keep the app open all day, so without this a deploy never reaches them.
const VERSION_CHECK_MS = 60_000;
// During maintenance the same check runs faster, so staff get back in within seconds of it ending.
const MAINTENANCE_CHECK_MS = 5_000;

export default function App() {
  const { isOnline } = useNetworkStatus();

  const [user, setUser] = useState<SessionUser | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [changingPassword, setChangingPassword] = useState(false);
  const [features, setFeatures] = useState<HealthFeatures | null>(null);

  const [tab, setTab] = useState<Tab>('shoot');
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('dark')) return true;
      return typeof localStorage !== 'undefined' && localStorage.getItem('rlj-theme') === 'dark';
    } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('rlj-theme', darkMode ? 'dark' : 'light'); } catch {}
  }, [darkMode]);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [queue, setQueue] = useState<QueueDepth>({ queued: 0, running: 0, failed: 0 });
  const [error, setError] = useState<string | null>(null);
  // A failure that means EVERY photo is stuck, not just one - e.g. the AI
  // account hit its spend limit. Shown to every signed-in person, not just
  // an admin, so nobody keeps shooting into a queue that has stopped moving.
  const [blockingIssue, setBlockingIssue] = useState<BlockingIssue | null>(null);

  // A 401 on any request drops straight back to sign-in, rather than leaving
  // an empty screen that silently fails every action.
  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null));
    setMaintenanceHandler(() => setMaintenance(true));
  }, []);

  // Maintenance shuts out everyone but admins. The server enforces it; this
  // only decides which screen to show.
  const [maintenance, setMaintenance] = useState(false);
  const [adminSignIn, setAdminSignIn] = useState(false);
  const [showStaffScreen, setShowStaffScreen] = useState(false);
  const shutOut = maintenance && !user?.isAdmin;
  // Once the app has been shown it stays mounted under the maintenance screen,
  // so a photo someone was in the middle of is still there afterwards.
  const appShown = useRef(false);
  const changeMaintenance = useCallback(async (on: boolean) => {
    const state = await api.setMaintenance(on);
    setMaintenance(state.on);
    return state;
  }, []);

  // The build this tab loaded, and whether the server now serves a newer one.
  const loadedBuild = useRef<string | null>(null);
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    // Both are awaited, so nobody sees the sign-in form flash up before the maintenance screen.
    const session = api.session().then(setUser).catch(() => setUser(null));
    const health = api.health().then((h) => {
      setFeatures(h.features);
      setMaintenance(h.maintenance === true);
      loadedBuild.current = h.build ?? null;
    }).catch(() => undefined);
    void Promise.all([session, health]).finally(() => setCheckingSession(false));
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      api.health().then((h) => {
        // Missing when the phone is offline: keep what we last knew.
        if (typeof h.maintenance === 'boolean') setMaintenance(h.maintenance);
        if (!h.build) return;
        if (!loadedBuild.current) loadedBuild.current = h.build;
        else if (h.build !== loadedBuild.current) setUpdateReady(true);
      }).catch(() => undefined);
    }, maintenance ? MAINTENANCE_CHECK_MS : VERSION_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [maintenance]);

  // Forces a real update rather than trusting the service worker to notice
  // on its own - it should, but the browser's own timing for that is opaque
  // and not something to build reliability on. Unregistering means the very
  // next load is a plain, uncached fetch: guaranteed fresh, regardless of
  // whatever the old worker did or didn't detect.
  const forceUpdate = useCallback(() => {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.unregister())))
        .finally(() => window.location.reload());
    } else {
      window.location.reload();
    }
  }, []);

  // Applied automatically the next time the phone comes back to the app, so
  // nobody has to know to tap anything. The banner below covers a tab that
  // stays in view.
  useEffect(() => {
    if (!updateReady) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible') forceUpdate();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [updateReady, forceUpdate]);

  const lastList = useRef<string | undefined>(undefined);
  const latestRequest = useRef(0);
  const refresh = useCallback(async () => {
    if (!user) return;
    const request = ++latestRequest.current;
    try {
      const [productData, queueData] = await Promise.all([
        api.listProducts({ limit: 200 }),
        api.queueStatus(),
      ]);
      if (request !== latestRequest.current) return;
      // Keep the gallery and camera stable across unchanged polls.
      const snapshot = JSON.stringify(productData.products);
      if (lastList.current !== snapshot) {
        lastList.current = snapshot;
        setProducts(productData.products);
      }
      setQueue(prev => JSON.stringify(prev) === JSON.stringify(queueData.depth) ? prev : queueData.depth);
      setBlockingIssue(prev => JSON.stringify(prev) === JSON.stringify(queueData.blockingIssue) ? prev : queueData.blockingIssue);
      setError(null);
    } catch (err) {
      if (request !== latestRequest.current) return;
      // A transient poll failure should not throw an error banner up over a
      // working screen - only a real, repeatable problem is worth surfacing.
      if (err instanceof ApiError && err.status !== 401 && err.code !== 'MAINTENANCE') setError(err.message);
    }
  }, [user]);

  useEffect(() => {
    if (!user || shutOut) return;
    api.currentBatch().then((data) => setBatch(data.batch)).catch(() => undefined);

    let timer: number;
    let disposed = false;
    let busy = false;
    const schedule = () => {
      if (!disposed && !document.hidden) timer = window.setTimeout(poll, POLL_MS);
    };
    const poll = async () => {
      if (document.hidden || disposed || busy) return;
      busy = true;
      await refresh();
      busy = false;
      schedule();
    };
    const visibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    document.addEventListener('visibilitychange', visibility);
    void poll();
    return () => {
      disposed = true;
      latestRequest.current++;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [user, shutOut, refresh]);

  const handleLogout = useCallback(async () => {
    await api.logout().catch(() => undefined);
    setUser(null);
    lastList.current = undefined;
    setProducts([]);
  }, []);

  useEffect(() => {
    const boot = document.getElementById('rlj-boot-loader');
    if (!boot) return;
    const minVisibleMs = 280;
    const fadeMs = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 220;
    const timer = window.setTimeout(() => {
      if (checkingSession) {
        setCheckingSession(false);
        return;
      }
      boot.style.pointerEvents = 'none';
      boot.style.transition = 'opacity ' + fadeMs + 'ms';
      boot.style.opacity = '0';
      window.setTimeout(() => boot.remove(), fadeMs);
    }, checkingSession ? 15000 : Math.max(0, minVisibleMs - performance.now()));
    return () => window.clearTimeout(timer);
  }, [checkingSession]);

  if (checkingSession) return null;

  const signedIn = (next: SessionUser) => {
    setAdminSignIn(false);
    // An admin may have just ended maintenance on a staff phone: the next person must not land on a tab they cannot open.
    setTab('shoot');
    setUser(next);
  };
  const maintenanceScreen = (
    <MaintenanceScreen
      actionLabel="Admin sign in"
      onAction={() => {
        setAdminSignIn(true);
        if (user) void handleLogout();
      }}
    />
  );

  if (!user) {
    appShown.current = false;
    if (maintenance && !adminSignIn) return maintenanceScreen;
    return <LoginView onSignedIn={signedIn} aiConfigured={features?.ai ?? true} />;
  }
  if (shutOut && !appShown.current) return maintenanceScreen;
  appShown.current = true;

  const awaitingCount = products.filter((p) => p.status === 'awaiting_review').length;
  const problemCount = products.filter((p) => p.status === 'needs_reshoot' || p.status === 'needs_angle' || p.status === 'failed').length;
  const needsAngle = products.filter((p) => p.status === 'needs_angle');
  const recent = products.slice(0, 8);
  // Sent back for a new photo: each photographer sees their own, managers and admins see all.
  const toRetake = products.filter((p) => p.status === 'needs_reshoot' && (user.role !== 'photographer' || p.createdBy === user.id));

  const canManage = user.role !== 'photographer';
  const tabs: { key: Tab; label: string; icon: typeof Camera; badge?: number; adminOnly?: boolean; managerOnly?: boolean }[] = [
    { key: 'shoot', label: 'Shoot', icon: Camera, badge: toRetake.length },
    { key: 'review', label: 'Review', icon: ClipboardCheck, badge: awaitingCount + problemCount },
    // Hidden until the server has it switched on (CATALOGUE_MEDIA).
    ...(features?.catalogueMedia && features.catalogueMedia !== 'off' ? [{ key: 'catalogue' as const, label: 'Catalogue', icon: Globe, managerOnly: true }] : []),
    { key: 'creative', label: 'AI Studio', icon: WandSparkles, managerOnly: true },
    { key: 'export', label: 'Export', icon: PackageOpen, managerOnly: true },
    { key: 'share', label: 'Share', icon: Share2, managerOnly: true },
    { key: 'archive', label: 'Archive', icon: Archive, managerOnly: true },
    { key: 'admin', label: 'Admin', icon: Settings, adminOnly: true },
  ];

  return (
    <>
    {shutOut && maintenanceScreen}
    {!shutOut && maintenance && showStaffScreen && (
      <MaintenanceScreen actionLabel="Back to admin" onAction={() => setShowStaffScreen(false)} />
    )}
    <div className={`studioShell min-h-screen bg-stone-50 ${darkMode ? 'studioDark' : ''}`} data-theme={darkMode ? 'dark' : 'light'} inert={shutOut || (maintenance && showStaffScreen)}>
      {changingPassword && <ChangePasswordDialog onClose={() => setChangingPassword(false)} />}
      <header className="sticky top-0 z-30 border-b border-stone-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <BrandLogo /><select className="phoneSection" aria-label="Studio section" value={tab} onChange={e=>setTab(e.target.value as Tab)}>
              {tabs.filter(t=>(!t.adminOnly||user.isAdmin)&&(!t.managerOnly||canManage)).map(t=><option key={t.key} value={t.key}>{t.label}{t.badge?' ('+t.badge+')':''}</option>)}
            </select><span className="studioName">RL Jewels<small>Photo Studio</small></span>
            {batch && (
              <span className="hidden max-w-36 truncate rounded-full bg-stone-100 px-3 py-1 text-xs text-stone-600 sm:inline">
                {batch.name}
              </span>
            )}
          </div>

          <div className="flex items-center gap-3 text-sm">
            <span className="hidden items-center gap-1.5 text-stone-500 lg:flex">
              <span className={`h-2 w-2 rounded-full ${queue.running > 0 ? 'animate-pulse bg-blue-500' : 'bg-stone-300'}`} />
              {queue.queued + queue.running > 0
                ? `${queue.queued + queue.running} processing`
                : queue.failed ? queue.failed + ' failed' : 'Queue clear'}
            </span>
            <span className="max-w-24 truncate text-stone-700 sm:max-w-48">{user.displayName}</span>
            <button
              type="button"
              aria-label={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
              aria-pressed={darkMode}
              onClick={() => setDarkMode((d) => !d)}
              className="studioThemeBtn inline-flex min-h-11 min-w-11 justify-center items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-stone-600 hover:bg-stone-100"
            >
              {darkMode ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4" />} <span className="hidden sm:inline">{darkMode ? 'Light' : 'Dark'}</span>
            </button>
            <button
              type="button"
              aria-label="Change password" onClick={() => setChangingPassword(true)}
              className="inline-flex min-h-11 min-w-11 justify-center items-center gap-1.5 rounded-lg px-2 py-1.5 text-stone-600 hover:bg-stone-100"
            >
              <KeyRound className="w-4 h-4" /> <span className="hidden sm:inline">Password</span>
            </button>
            <button
              type="button"
              aria-label="Sign out" onClick={handleLogout}
              className="inline-flex min-h-11 min-w-11 justify-center items-center gap-1.5 rounded-lg px-2 py-1.5 text-stone-600 hover:bg-stone-100"
            >
              <LogOut className="w-4 h-4" /> <span className="hidden sm:inline">Sign out</span>
            </button>
          </div>
        </div>

        <nav className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-4 pb-2">
          {tabs.filter((t) => (!t.adminOnly || user.isAdmin) && (!t.managerOnly || canManage)).map(({ key, label, icon: Icon, badge }) => (
            <button
              key={key}
              type="button"
              aria-current={tab === key ? "page" : undefined}
              onClick={() => setTab(key)}
              className={`flex min-h-11 shrink-0 items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                tab === key ? 'bg-[#601b31] text-white' : 'text-stone-600 hover:bg-stone-100'
              }`}
            >
              <Icon className="w-4 h-4" /> {label}
              {badge ? (
                <span className={`rounded-full px-1.5 py-0.5 text-xs ${tab === key ? 'bg-white/20' : 'bg-amber-100 text-amber-800'}`}>
                  {badge}
                </span>
              ) : null}
            </button>
          ))}
        </nav>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6">
        <div className="studioTitle" key={tab}><span>RL JEWELS &nbsp; / &nbsp; PHOTO STUDIO</span><strong>{({creative:'AI Studio',shoot:'Capture',review:'Review',catalogue:'Catalogue',share:'Share',export:'Export',archive:'Archive',admin:'Settings'})[tab]}</strong></div>
        {updateReady && (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-sky-50 border border-sky-200 px-4 py-3 text-sm text-sky-900">
            <RefreshCw className="w-4 h-4 shrink-0" />
            <span className="flex-1">A new version of the app is ready.</span>
            <button
              type="button"
              onClick={forceUpdate}
              className="min-h-[44px] rounded-lg bg-sky-700 px-4 py-2 font-medium text-white hover:bg-sky-800"
            >
              Update now
            </button>
          </div>
        )}

        {maintenance && user.isAdmin && (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 border border-amber-300 px-4 py-3 text-sm text-amber-950">
            <Wrench className="w-4 h-4 shrink-0" />
            <span className="flex-1 min-w-48">
              <strong>Maintenance is on.</strong> Staff see the maintenance screen. Waiting photos are held safely and no new processing starts.
            </span>
            <button type="button" onClick={() => setShowStaffScreen(true)} className="min-h-[44px] rounded-lg border border-amber-400 px-4 font-medium hover:bg-amber-100">
              See staff screen
            </button>
            <button
              type="button"
              onClick={() => { changeMaintenance(false).catch((err) => setError(err instanceof ApiError ? err.message : 'Could not turn maintenance off.')); }}
              className="min-h-[44px] rounded-lg bg-[#601b31] px-4 font-medium text-white hover:bg-[#4a1526]"
            >
              Turn off
            </button>
          </div>
        )}

        {/* Shown to every signed-in person, not just an admin: staff should
            know the queue has actually stopped moving and it isn't their
            fault, rather than keep shooting into it wondering why nothing
            comes back. */}
        {blockingIssue && (
          <div className="mb-4 flex items-start gap-2 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-900">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-medium">Photos have stopped processing.</p>
              <p className="mt-0.5">{linkify(blockingIssue.message)}</p>
              <p className="mt-1 text-xs text-red-700">
                Stuck since {new Date(blockingIssue.since).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })} today.
                This will clear on its own the moment a photo goes through again.
              </p>
            </div>
          </div>
        )}

        {!isOnline && (
          <div className="mb-4 flex items-center gap-2 rounded-xl bg-amber-50 border border-amber-200 px-4 py-3 text-sm text-amber-900">
            <WifiOff className="w-4 h-4" /> You are offline. Captures cannot be queued until the connection is back.
          </div>
        )}

        {features && !features.ai && (
          <div className="mb-4 flex items-start gap-2 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-800">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              <strong>GEMINI_API_KEY is not set on the server.</strong> Photos can be captured and will queue, but nothing
              will be processed until an admin sets the key and restarts.
            </span>
          </div>
        )}

        {error && (
          <div className="mb-4 flex items-start gap-2 rounded-xl bg-red-50 border border-red-200 px-4 py-3 text-sm text-red-800">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /><span>{error}</span>
          </div>
        )}

        {tab === 'shoot' && (
          <StudioStatus queue={queue} review={awaitingCount} issues={problemCount}
            status={!isOnline ? 'Offline' : maintenance ? 'Maintenance' : error ? 'Refresh failed' : blockingIssue || features?.ai === false ? 'AI paused' : queue.running ? 'Processing' : queue.queued ? 'Waiting' : 'Idle'}
            onReview={() => setTab('review')} />
        )}

        {tab === 'shoot' && (
          <ShootView
            batch={batch}
            onQueued={refresh}
            recent={recent}
            needsAngle={needsAngle}
            toRetake={toRetake}
          />
        )}
        {tab === 'review' && <ReviewView products={products} onChanged={refresh} role={user.role} />}
        {tab === 'catalogue' && canManage && <CatalogueView />}
        {canManage && <div hidden={tab!=='creative'}><CreativeStudio active={tab==='creative'} products={products} userId={user.id} darkMode={darkMode} onToggleDark={() => setDarkMode((d) => !d)} key={user.id}/></div>}
        {tab === 'share' && canManage && <ShareView />}
        {tab === 'archive' && canManage && <ArchiveView isAdmin={user.isAdmin} />}
        {tab === 'export' && canManage && <ExportView driveConfigured={features?.driveExport ?? false} />}
        {tab === 'admin' && user.isAdmin && <AdminView maintenance={maintenance} onMaintenanceChange={changeMaintenance} />}
      </main>
    </div>
    </>
  );
}
