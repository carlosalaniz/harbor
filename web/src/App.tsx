import { useCallback, useEffect, useState } from 'react';
import type { CatalogItemDto, InstanceSummary } from '../../src/contracts/api';
import { api, forgetToken, hasToken, restoreRemembered } from './api';
import { AuthScreen, Login, UnlockForm } from './app/auth';
import { appLabel } from './app/components';
import { Mark } from './app/icons';
import { NAV_ICON, SearchIcon } from './app/nav-icons';
import { AppWindow } from './app/app-window/AppWindow';
import type { AppPage } from './app/app-rows';
import { InstallWizard, PlanDialog, PublishWizard, UploadPackageDialog, type PublishMode } from './app/dialogs';
import { Home } from './app/pages/Home';
import { Notifications } from './app/pages/Notifications';
import { WhoCanOpen } from './app/pages/WhoCanOpen';
import { OwnApps } from './app/pages/OwnApps';
import { Store } from './app/pages/Store';
import { DownBanner } from './app/DownBanner';
import { lazyPage } from './app/lazy-page';
import { useRoute, type Route } from './app/router';
import { pageTitle } from './app/page-title';
import { ACCESS, MENU, PAGES, SECTIONS } from './app/places';
import { applySurfacesOpacity, applyTheme, applyWallpaperPhoto, bootWallpaper, readSurfacesOpacity, readTheme, syncWallpaperPicture } from './app/theme';
import { isMockUi } from './mock/api';
import { Palette, usePaletteShortcut } from './app/Palette';
import { SetupWizard } from './app/Setup';
import type { SetupStatusDto } from '../../src/contracts/api';
import { useConsole, type Console } from './app/store';
import { FinishedPanel, MenuQueue, QueueWindow } from './app/QueueWindow';
import { usePhone } from './app/tray-room';

// #62: Settings (with the QR code maker) loads when it is opened, not with Home
const Settings = lazyPage(() => import('./app/pages/Settings').then((m) => m.Settings));
const WaysIn = lazyPage(() => import('./app/pages/WaysIn').then((m) => m.WaysIn));

// setup-words: the setup wizard's recovery step again, after a reload (the words are in memory only)
type View = { kind: 'login' } | { kind: 'console' } | { kind: 'setup-words'; words: string; status: SetupStatusDto };
applyTheme(readTheme());
bootWallpaper();
applySurfacesOpacity(readSurfacesOpacity());
void api.hasWallpaper().then(applyWallpaperPhoto);

export function App() {
  // Design mode renders the console straight from fixtures: no daemon, no login.
  // Preview the login screen with ?screen=login for visual review.
  if (isMockUi()) {
    try {
      const screen = new URLSearchParams(window.location.search).get('screen');
      if (screen === 'login')
        return (
          <AuthScreen>
            <Login notice={null} onDone={() => undefined} />
          </AuthScreen>
        );
    } catch {
      /* ignore */
    }
    return <ConsoleShell onAuthLost={() => undefined} />;
  }
  // A remembered browser resumes silently: the stored token is restored into memory
  // and the first poll decides (valid → console, expired/revoked → login).
  const [view, setView] = useState<View>(() => (hasToken() || restoreRemembered() ? { kind: 'console' } : { kind: 'login' }));
  const [notice, setNotice] = useState<string | null>(null);
  // first run: no administrator yet → the setup wizard instead of the login form
  const [setup, setSetup] = useState<SetupStatusDto | null | undefined>(undefined);
  useEffect(() => {
    if (view.kind !== 'login') return;
    document.title = 'Log in · Harbor';
    api.setupStatus().then((s) => setSetup(s.needed ? s : null), () => setSetup(null));
  }, [view.kind]);
  const onAuthLost = useCallback((msg?: string) => {
    forgetToken();
    // an explicit message (e.g. "Logged out.") must not be replaced by a racing poll's generic one
    setNotice((prev) => msg ?? prev ?? 'Your session ended. Log in again to continue; running operations keep going on the server.');
    setView({ kind: 'login' });
  }, []);
  if (view.kind === 'login' && setup) {
    return <SetupWizard status={setup} onDone={() => (setSetup(null), setView({ kind: 'console' }))} />;
  }
  if (view.kind === 'login') {
    return (
      <AuthScreen>
        <Login
          notice={notice}
          onDone={(password) => {
            setNotice(null);
            void unconfirmedSetupWords(password).then((v) => setView(v ?? { kind: 'console' }));
          }}
        />
      </AuthScreen>
    );
  }
  if (view.kind === 'setup-words') return <SetupWizard status={view.status} resume={view.words} onDone={() => setView({ kind: 'console' })} />;
  return <ConsoleShell onAuthLost={onAuthLost} />;
}

// The page was reloaded (or closed) on the wizard's recovery step: the password just typed shows the words again.
async function unconfirmedSetupWords(password: string): Promise<View | null> {
  try {
    if (!(await api.system()).recovery.setup) return null;
    const [{ recoveryKey }, status] = await Promise.all([api.showRecoveryKey(password), api.setupStatus()]);
    return { kind: 'setup-words', words: recoveryKey, status };
  } catch {
    return null; // Home still reminds
  }
}

function ConsoleShell({ onAuthLost }: { onAuthLost: (msg?: string) => void }) {
  const c = useConsole(onAuthLost);
  const [noticeError, setNoticeError] = useState<string | null>(null);
  const [route, go] = useRoute();
  const [storeItem, setStoreItemRaw] = useState<CatalogItemDto | null>(null);
  // decision 170: the app page (Open once installed) or straight to the install page for another copy
  const [storeMode, setStoreMode] = useState<'page' | 'copy'>('page');
  const setStoreItem = useCallback((item: CatalogItemDto | null, mode: 'page' | 'copy' = 'page') => {
    setStoreMode(mode);
    setStoreItemRaw(item);
  }, []);
  const [drawer, setDrawerRaw] = useState<InstanceSummary | null>(null);
  // decision 358: the page an app window opens on. "Who can open my apps" leads to "Who can open it", the rest to its list
  const [drawerPage, setDrawerPage] = useState<AppPage | null>(null);
  const setDrawer = useCallback((i: InstanceSummary | null, page: AppPage | null = null) => {
    setDrawerPage(page);
    setDrawerRaw(i);
  }, []);
  const [publishing, setPublishing] = useState<InstanceSummary | null>(null);
  const [publishMode, setPublishMode] = useState<PublishMode>('domain');
  const [palette, setPalette] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [doing, setDoing] = useState(false); // the window with everything Harbor runs and ran
  const openDoing = useCallback(() => setDoing(true), []);
  const phone = usePhone();
  const openPalette = useCallback(() => setPalette(true), []);
  usePaletteShortcut(openPalette);

  // the browser tab carries the page and the machine's name
  useEffect(() => {
    document.title = pageTitle(route, c.data.system?.deviceName);
  }, [route, c.data.system?.deviceName]);

  // The wallpaper picture follows the daemon (uploaded or rotating); the version busts the cache when it changes.
  const wp = c.data.appearance?.wallpaper;
  useEffect(() => {
    if (wp) syncWallpaperPicture({ present: wp.kind !== 'none', version: wp.version });
  }, [wp?.kind, wp?.version]);

  // Deep links: #/store/<id> opens the app page; #/app/<id> opens the app's window.
  useEffect(() => {
    if (route.page === 'store' && route.packageId) {
      const item = c.data.catalog.find((i) => i.id === route.packageId);
      if (item) setStoreItem(item);
    }
    if (route.page === 'app') {
      const inst = c.data.instances.find((i) => i.id === route.instanceId);
      if (inst) setDrawer(inst);
    }
  }, [route, c.data.catalog, c.data.instances]);

  // Keep the drawer's instance fresh while polling.
  const liveDrawer = drawer ? (c.data.instances.find((i) => i.id === drawer.id) ?? drawer) : null;
  const livePublishing = publishing ? (c.data.instances.find((i) => i.id === publishing.id) ?? publishing) : null;

  const page = route.page === 'app' ? 'home' : route.page;
  // a page one step below Settings or Who can open my apps (decision 357)
  const wayIn = route.page === 'publishing' ? ACCESS.find((a) => a.id === route.section) : undefined;
  const here = PAGES.find((p) => p.id === page);
  const below = Boolean(wayIn) || Boolean(here?.under) || (route.page === 'settings' && SECTIONS.some((x) => x.id === route.section && x.id !== 'developer'));
  const unread = c.data.notifications?.unread ?? 0;
  const mock = isMockUi();
  const trayShown = c.finished.length > 0 || (phone && c.queue.active.length > 0);
  // Decision 190: Harbor restarted since the last password, so encrypted apps and backups wait for it. A remembered
  // session lands on the lock screen (like a phone after a reboot) instead of a console whose apps say Locked.
  if (c.data.system?.unlockNeeded) {
    return (
      <AuthScreen sub="Harbor restarted. Enter your password to unlock your apps.">
        <UnlockForm onDone={() => void c.refresh()} onAuthLost={onAuthLost} />
      </AuthScreen>
    );
  }
  return (
    <div className={`shell on-${page} ${trayShown ? 'with-tray' : ''}`}>
      {/* focus moves by hand: the address after # belongs to the router */}
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to the page
      </a>
      {c.data.system?.developerMode?.enabled && (
        <p className="devmode-banner" role="status">
          <span>
            <strong>Developer mode is on.</strong> Apps you upload or add from git can ask for full control of this machine.
          </span>
          <button className="btn ghost small" onClick={() => go({ page: 'settings', section: 'developer' })}>
            Turn it off…
          </button>
        </p>
      )}
      {mock && (
        <p className="mock-banner" role="status">
          Design mode — fixtures only, nothing runs. <a href="#/store">Store</a> · <a href="#/settings/appearance">Look</a> · <a href="#/settings">Settings</a>
        </p>
      )}
      <nav className="sidebar" aria-label="Main">
        <div className="brand">
          <span className="logo" aria-hidden="true">
            <Mark size={20} />
          </span>
          <span className="brand-name">Harbor</span>
        </div>
        <button className="btn ghost search-btn" onClick={openPalette} title="Search apps, store and settings (⌘K)">
          <SearchIcon />
          <span>Search</span>
          <kbd aria-hidden="true">⌘K</kbd>
        </button>
        <ul>
          {MENU.map((p) => {
            const active = page === p.id || here?.under === p.id;
            return (
              <li key={p.id}>
                <a href={`#/${p.id}`} className={active ? 'active' : ''} aria-current={active ? (below ? 'true' : 'page') : undefined}>
                  <span className="nav-icon" aria-hidden="true">
                    {NAV_ICON[p.id](active)}
                  </span>
                  <span className="nav-long">
                    {p.label}
                    {p.id === 'notifications' && unread > 0 && <span className="visually-hidden">: {unread} unread</span>}
                  </span>
                  <span className="nav-short" aria-hidden="true">
                    {p.short}
                  </span>
                  {p.id === 'notifications' && unread > 0 && (
                    <span className="badge nav-badge" aria-hidden="true">
                      {unread > 99 ? '99+' : unread}
                    </span>
                  )}
                </a>
              </li>
            );
          })}
        </ul>
        <MenuQueue c={c} onOpen={openDoing} />
      </nav>
      <main id="main" tabIndex={-1} className={`content ${below ? 'below' : page === 'settings' ? 'set-page' : ''}`}>
        <DownBanner c={c} />
        {/* phones have no sidebar, so the search sits on top of the page; the Store has its own (#62) */}
        {page !== 'store' && !below && (
          <button className="btn phone-search" onClick={openPalette}>
            <SearchIcon />
            <span>Search apps and settings</span>
          </button>
        )}
        <HttpsBanner c={c} go={go} />
        {c.loadError && (
          <p className="error banner" role="alert">
            Cannot load: {c.loadError}
          </p>
        )}
        {noticeError && (
          <p className="error banner" role="alert">
            {noticeError}{' '}
            <button className="btn ghost icon" onClick={() => setNoticeError(null)} aria-label="Dismiss">
              ×
            </button>
          </p>
        )}
        {page === 'home' && <Home c={c} onOpenApp={setDrawer} onGoStore={() => go({ page: 'store' })} onPick={setStoreItem} />}
        {page === 'store' && (
          <Store
            c={c}
            onOpen={(item) => setStoreItem(item)}
            onAddOwn={() => setUploading(true)}
          />
        )}
        {page === 'own-apps' && <OwnApps c={c} onOpen={(item) => setStoreItem(item)} onManage={(i) => setDrawer(i)} onAdd={() => setUploading(true)} />}
        {page === 'publishing' && (wayIn ? <WaysIn c={c} section={wayIn.id} title={wayIn.label} /> : <WhoCanOpen c={c} onChange={(i) => setDrawer(i, 'open')} />)}
        {page === 'notifications' && <Notifications c={c} onOpenApp={(id) => setDrawer(c.data.instances.find((i) => i.id === id) ?? null)} />}
        {route.page === 'settings' && <Settings c={c} section={route.section} onSection={(section) => go({ page: 'settings', section })} />}
      </main>

      {uploading && (
        <UploadPackageDialog
          onClose={() => setUploading(false)}
          onDone={() => {
            void c.refresh();
          }}
          onInstall={(item) => {
            // decision 226, step 7: the app came from GitHub; its install page opens like any App Store app's
            setUploading(false);
            setStoreItem(item);
          }}
        />
      )}
      {storeItem && !c.pending && (
        <InstallWizard
          key={`${storeItem.id}:${storeMode}`}
          item={c.data.catalog.find((i) => i.id === storeItem.id) ?? storeItem}
          mode={storeMode}
          onOpenInstance={(i) => {
            setStoreItem(null);
            setDrawer(i);
          }}
          instances={c.data.instances}
          installed={c.data.instances.filter((i) => i.packageId === storeItem.id).length}
          onRemovePackage={() => {
            void api.removePackage(storeItem.id).then(
              () => {
                setStoreItem(null);
                void c.refresh();
              },
              (e: Error) => setNoticeError(e.message),
            );
          }}
          onClose={() => {
            setStoreItem(null);
            if (route.page === 'store' && route.packageId) go({ page: 'store' });
          }}
          onStart={(a) => {
            setStoreItem(null);
            void c.start(a);
          }}
        />
      )}
      {liveDrawer && !c.pending && !publishing && (
        <AppWindow
          key={liveDrawer.id}
          c={c}
          inst={liveDrawer}
          startPage={drawerPage}
          exposures={c.data.exposures.filter((e) => e.instanceId === liveDrawer.id)}
          onClose={() => {
            setDrawer(null);
            if (route.page === 'app') go({ page: 'home' });
          }}
          onAction={(a) => {
            setDrawer(null);
            void c.start(a);
          }}
          onPublish={(mode) => {
            setDrawerPage('open'); // the window comes back on the page it left
            setPublishMode(mode);
            setPublishing(liveDrawer);
          }}
        />
      )}
      {livePublishing && !c.pending && (
        <PublishWizard
          inst={livePublishing}
          exposures={c.data.exposures.filter((e) => e.instanceId === livePublishing.id)}
          tools={c.data.tools}
          mode={publishMode}
          name={appLabel(livePublishing, c.data.instances)}
          onBack={() => setPublishing(null)}
          onClose={() => {
            setPublishing(null);
            setDrawer(null);
            if (route.page === 'app') go({ page: 'home' });
          }}
          onStart={(a) => {
            setPublishing(null);
            setDrawer(null);
            void c.start(a);
          }}
        />
      )}
      {palette && (
        <Palette
          c={c}
          go={(r) => go(r)}
          onOpenApp={(i) => setDrawer(i)}
          onAbout={(item) => {
            go({ page: 'store' });
            setStoreItem(item);
          }}
          onQueue={openDoing}
          from={here?.short ?? 'Home'}
          onClose={() => setPalette(false)}
        />
      )}
      <PlanDialog c={c} />
      {doing && !c.pending && <QueueWindow c={c} onClose={() => setDoing(false)} />}
      <FinishedPanel c={c} onOpen={openDoing} />
    </div>
  );
}

// The first-visit helper (decision 109): the browser's own scary page for the
// HTTPS address cannot be styled by Harbor, so the plain-HTTP console carries
// the pointer instead. Shown only when secure addresses are on AND this page
// was opened over plain HTTP — the one combination where the operator has the
// secure address but is not using it yet.
function HttpsBanner({ c, go }: { c: Console; go: (r: Route) => void }) {
  const state = c.data.system?.network.https;
  const [dismissed, setDismissed] = useState(false);
  if (!state?.enabled || !state.url) return null;
  if (dismissed) return null;
  try {
    if (window.location.protocol === 'https:') return null;
  } catch {
    // no window (tests): show the banner
  }
  return (
    <p className="notice banner" role="status">
      Secure addresses are on — open Harbor at{' '}
      <a href={state.url} target="_blank" rel="noopener noreferrer">
        {state.url}
      </a>{' '}
      with no warning once this browser trusts the certificate.{' '}
      <button className="btn ghost small" onClick={() => go({ page: 'publishing', section: 'home' })}>
        How to trust it…
      </button>{' '}
      <button className="btn ghost icon" onClick={() => setDismissed(true)} aria-label="Dismiss">
        ×
      </button>
    </p>
  );
}
