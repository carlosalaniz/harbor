import { useEffect, useRef, useState } from 'react';
import type { AddressOptionsDto, CatalogItemDto, HostStorageDto, InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import { nextStepText, openAppText, ownLoginText } from '../access-text';
import { linkCandidates } from '../app-links';
import { FolderPicker, InPage, copiesOf } from '../components';
import { defaultCopyName, installView, nameProblem } from '../copies';
import { FormatDriveDialog } from '../FormatDriveDialog';
import { internetLabel, type InternetMode } from '../internet-text';
import { reachText } from '../reach-text';
import { usePackageNotes } from '../ReadmeView';
import type { Action } from '../store';
import { PageWindow } from '../window';
import { AppPage } from './AppPage';
import { stillNeeded } from './app-facts';
import { InstallPage } from './InstallPage';
import { chosenLocation } from './location';
import { FilesPage, MorePage, NotesPage, PlacePage, ReachPage, WayOutPage, driveName } from './pages';
import { freeBytes } from './sizes';

type Page = 'install' | 'notes' | 'place' | 'reach' | 'internet' | 'files' | 'more';

// An app in the App Store, in one window: its page, the install page behind it, and a page for each choice. Everything the
// operator picks lives here, so nothing typed is lost on the way back; the pages are the files next to this one.
export function InstallWizard({ item, from, instances = [], onClose, onStart, onRemovePackage, onOpenInstance }: { item: CatalogItemDto; from: string; instances?: InstanceSummary[]; onClose: () => void; onStart: (a: Action) => void; onRemovePackage?: () => void; onOpenInstance?: (i: InstanceSummary) => void }) {
  // Decision 170: an installed app's page opens the copy you have; "Add another copy" (copyable apps only) opens the
  // install page, which says it is a separate copy and asks for its name (prefilled with the name the daemon proposes,
  // e.g. immich-2). A one-copy app whose only copy was removed with its data kept brings that copy back instead of
  // offering an install the daemon refuses (decision 170: no dead buttons).
  const [page, setPage] = useState<Page | null>(null);
  const copies = copiesOf(item.id, instances);
  const copyable = item.multiInstance !== false;
  const copyMode = copies.active.length > 0;
  const notes = usePackageNotes(item.id);
  const [name, setName] = useState(() => (copyMode ? defaultCopyName(item, instances) : ''));
  const nameTrim = name.trim();
  // the same check, shown next to whichever name field is on screen (the copy notice, or More options)
  const nameError = nameProblem(name, instances, copyMode);
  // Decision 126: which installed app satisfies each link ('' = none, optional links only).
  const [linkPick, setLinkPick] = useState<Record<string, string>>({});
  const linkSel = (l: CatalogItemDto['links'][number]) => linkPick[l.id] ?? (l.optional ? '' : (linkCandidates(l, instances)[0]?.id ?? ''));
  const links = Object.fromEntries(item.links.filter((l) => linkSel(l)).map((l) => [l.id, { instanceId: linkSel(l) }]));
  const missingLinks = item.links.filter((l) => !l.optional && !linkSel(l));
  // values the app needs from the operator (decision 125): in memory only, sent with the approval of the review
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  // storage claim id -> host folder ('' = managed volume)
  const [folders, setFolders] = useState<Record<string, string>>({});
  const [picking, setPicking] = useState<string | null>(null); // claim id being chosen
  const [candidates, setCandidates] = useState<HostStorageDto['installCandidates'] | null>(null);
  const [devices, setDevices] = useState<HostStorageDto['devices']>([]);
  // One storage question (decisions 97, 148): the whole app, its data included, is sealed either
  // in the Harbor data folder ('local', Harbor's own key, silent unlock) or on a drive at
  // <mount>/harbor-apps/<package>/<instance>. Apps that offer a media folder default to the
  // plugged-in drive with the most free space; everything else defaults to this machine.
  const [placePick, setPlace] = useState<'local' | 'external' | null>(null);
  const [driveDir, setDriveDir] = useState<string | null>(null); // selected drive candidate dir (<mount>/harbor-apps)
  const [passphrase, setPassphrase] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [busyDevice, setBusyDevice] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [formatTarget, setFormatTarget] = useState<HostStorageDto['devices'][number] | null>(null);
  // Main address (decision 116): only choices that exist right now; apps that need HTTPS cannot pick plain http.
  const [addr, setAddr] = useState<AddressOptionsDto | null>(null);
  const [mainPick, setMainPick] = useState<string | null>(null); // 'local' | 'tailnet' | 'public:<host>'
  // Decision 186: Also on Tailscale. Ticked by default while Every app on Tailscale is on; the request carries the
  // choice only when it differs from that (absent = the policy decides).
  const [tailnetPolicyOn, setTailnetPolicyOn] = useState(false);
  const [tailnetPick, setTailnetPick] = useState<boolean | null>(null);
  useEffect(() => {
    api.addressOptions().then(setAddr, () => setAddr({ local: { kind: 'loopback', host: 'localhost' }, tailnet: null, domains: [] }));
    api.tailnetAll().then(
      (p) => setTailnetPolicyOn(p.enabled),
      () => setTailnetPolicyOn(false),
    );
  }, []);
  const localOk = !item.requiresHttps || (addr?.local.kind ?? 'loopback') !== 'http';
  const mainChoices: { id: string; label: string; sub: string; ok: boolean }[] = addr
    ? [
        { id: 'local', label: addr.local.kind === 'loopback' ? 'This machine only' : 'Your home network', sub: addr.local.kind === 'loopback' ? 'No other device can open it' : `${addr.local.kind}://${addr.local.host}`, ok: localOk },
        ...(addr.tailnet ? [{ id: 'tailnet', label: 'Tailscale', sub: `https://${addr.tailnet.hostname}`, ok: true }] : []),
        ...(item.access?.keepPrivate ? [] : addr.domains).map((d) => ({ id: `public:${d}`, label: `Your domain ${d}`, sub: `https://${d}`, ok: true })),
      ]
    : [];
  const mainSel = mainPick ?? mainChoices.find((m) => m.ok)?.id ?? null;
  const mainBlocked = addr !== null && !mainChoices.some((m) => m.ok);
  const main = mainSel === 'tailnet' ? { via: 'tailnet' as const } : mainSel?.startsWith('public:') ? { via: 'public' as const, hostname: mainSel.slice('public:'.length) } : undefined;
  const offerTailnet = Boolean(addr?.tailnet) && mainSel !== 'tailnet';
  // Decision 197: a new Harbor has the policy on, so its apps join Tailscale; "Not now" on an existing one is respected.
  const alsoTailnet = tailnetPick ?? tailnetPolicyOn;
  const tailnetReq = offerTailnet && tailnetPick !== null && tailnetPick !== tailnetPolicyOn ? { tailnet: tailnetPick } : {};
  const [askPassword, setAskPassword] = useState(item.access?.askByDefault ?? true); // decision 195; on unless the app asks itself
  const external = item.claims.filter((c) => c.external);
  const storage = Object.fromEntries(Object.entries(folders).filter(([, v]) => v.trim()).map(([k, v]) => [k, { hostPath: v.trim() }]));
  // Only the package folder is sent (<candidate>/<packageId>): the app's own folder gets its name at apply time, with the
  // -2 the daemon may add.
  const slugName = name.trim() || item.id;
  const dataCandidate = (candidates ?? []).find((cd) => cd.label.startsWith('Harbor data folder')) ?? null;
  const roomiest = (candidates ?? [])
    .filter((cd) => cd.eligible && !cd.label.startsWith('Harbor data folder') && devices.some((d) => d.mountpoint && (cd.dir === `${d.mountpoint}/harbor-apps` || cd.dir.startsWith(`${d.mountpoint}/`))))
    .sort((a, b) => (freeBytes(b) ?? 0) - (freeBytes(a) ?? 0))[0] ?? null;
  // Decision 157: the drive wins only when it has more room than this machine (a 14 GB stick must not
  // beat 219 GB on the system disk for a photo library); unknown local space lets a drive win.
  const localFree = dataCandidate ? freeBytes(dataCandidate) : null;
  const driveWins = roomiest !== null && (localFree === null || (freeBytes(roomiest) ?? 0) > localFree);
  const place = placePick ?? (driveWins && item.claims.some((c) => c.external) ? 'external' : 'local');
  const location = chosenLocation(place, driveDir, candidates, devices, dataCandidate);
  const { driveCandidate, formattedDrive, locationDrive, unmountedDrive, locationNeedsFormat, locationNeedsMount, locationBlocked } = location;
  const locationDir = place === 'local' ? (dataCandidate ? `${dataCandidate.dir}/${item.id}` : null) : driveCandidate ? `${driveCandidate.dir}/${item.id}` : null;
  const reloadStorage = () => {
    api.hostStorage().then(
      (s) => {
        setCandidates(s.installCandidates);
        setDevices(s.devices);
      },
      () => setCandidates([]),
    );
  };
  useEffect(() => {
    reloadStorage();
  }, []);
  // Default to the first eligible drive when the operator picks External.
  useEffect(() => {
    if (place !== 'external' || driveDir !== null) return;
    const first = roomiest ?? (candidates ?? []).filter((cd) => !cd.label.startsWith('Harbor data folder') && cd.eligible).sort((a, b) => (freeBytes(b) ?? 0) - (freeBytes(a) ?? 0))[0] ?? null;
    if (first) setDriveDir(first.dir);
  }, [place, candidates, driveDir, roomiest]);
  // A mount/format is a root oneshot that takes seconds: poll the per-device
  // status until it settles, then reload the candidate list so the row flips
  // by itself (an unmounted drive becomes eligible; a formatted one too).
  const watchDevice = (name: string) => {
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      api.deviceStatus(name).then(
        (st) => {
          if (st.state === 'mounted' || st.state === 'unmounted' || st.state === 'failed' || tries >= 20) {
            clearInterval(t);
            setBusyDevice(null);
            if (st.state === 'failed') setDeviceError(st.message);
            // A fresh mount makes the drive's apps folder selectable: pick it
            // so the wizard continues straight to the passphrase.
            if (st.state === 'mounted' && st.mountpoint) {
              setPlace('external');
              setDriveDir(`${st.mountpoint}/harbor-apps`);
            }
            reloadStorage();
          }
        },
        (e: Error) => {
          clearInterval(t);
          setBusyDevice(null);
          setDeviceError(e.message);
        },
      );
    }, 1500);
  };
  const watchFormat = (name: string) => {
    let tries = 0;
    const t = setInterval(() => {
      tries += 1;
      api.formatStatus(name).then(
        (st) => {
          if (st.state === 'formatted' || st.state === 'failed' || tries >= 120) {
            clearInterval(t);
            setBusyDevice(null);
            if (st.state === 'failed') setDeviceError(st.message);
            // Formatting remounts at the usual place: select the now-eligible
            // apps folder (also repairs a bare mountpoint pick like /mnt/usb20fd).
            if (st.state === 'formatted' && st.mountpoint) {
              setPlace('external');
              setDriveDir(`${st.mountpoint}/harbor-apps`);
            }
            reloadStorage();
          }
        },
        (e: Error) => {
          clearInterval(t);
          setBusyDevice(null);
          setDeviceError(e.message);
        },
      );
    }, 2000);
  };
  const mount = (name: string) => {
    setDeviceError(null);
    if (busyDevice) return;
    setBusyDevice(name);
    api.mountDevice(name).then(
      () => watchDevice(name),
      (e: Error) => {
        setBusyDevice(null);
        setDeviceError(e.message);
      },
    );
  };
  const format = (name: string) => {
    setDeviceError(null);
    if (busyDevice) return;
    setBusyDevice(name);
    setFormatTarget(null);
    api.formatDevice(name).then(
      () => watchFormat(name),
      (e: Error) => {
        setBusyDevice(null);
        setDeviceError(e.message);
      },
    );
  };
  // Local seals with Harbor's own key — no passphrase to type, nothing to
  // remember. A custom passphrase is opt-in (portability on another machine
  // needs it); external drives always need one (portable by nature).
  const [customPass, setCustomPass] = useState(false);
  // Reset the opt-in when the place changes.
  useEffect(() => {
    setCustomPass(false);
  }, [place]);
  // A passphrase is opt-in wherever the app lives (decision 106): without one
  // the Harbor recovery key is what opens the app on another machine.
  const locationMissingPass = customPass && passphrase.length < 8;
  const genPassphrase = () => {
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    setPassphrase(btoa(String.fromCharCode(...bytes)).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24) || 'harbor-recovery-key');
  };
  // decision 184: internet access; the package's default unless the operator picks another
  const internetDefault: InternetMode = item.internet ?? 'direct';
  const [internetPick, setInternetPick] = useState<InternetMode>(internetDefault);
  // apps about your own films, music or documents ask for the folder up front; for the others it is an option (#60)
  const optionalFolders = external.filter((c) => !c.external!.required);
  const askFolders = optionalFolders.length > 0 && ['media', 'files'].includes(item.presentation.category);
  const own = optionalFolders.length > 0 ? { claims: optionalFolders, folders, setFolders, setPicking } : null;
  const chosenFolders = optionalFolders.filter((c) => (folders[c.id] ?? '').trim());
  const canAsk = item.login?.locked === null;
  const hasPassword = item.login?.locked === 'required' || (canAsk && askPassword);
  const onTailscale = Boolean(addr?.tailnet) && (mainSel === 'tailnet' || alsoTailnet);
  const home = addr !== null && addr.local.kind !== 'loopback';
  const onInternet = mainSel?.startsWith('public:') ? mainSel.slice('public:'.length) : null;
  const reach = reachText({ home, tailscale: onTailscale, internet: onInternet !== null });
  const urls = [home ? `${addr.local.kind}://${addr.local.host}` : null, onTailscale && addr?.tailnet ? `https://${addr.tailnet.hostname}` : null, onInternet ? `https://${onInternet}` : null].filter(Boolean).join(' · ');
  const plain = external.filter((c) => (folders[c.id] ?? '').trim()).map((c) => c.purpose.toLowerCase());
  const opens = `After a restart it opens when you ${customPass ? 'type its passphrase' : 'log in'}.`;
  const encrypted = `Encrypted${customPass ? ' with your own passphrase' : ''}${plain.length ? `, except ${plain.join(' and ')} in your folder` : ''}`;
  const placeName = place === 'local' ? 'This machine' : driveCandidate ? driveName(driveCandidate, devices) : (formattedDrive?.label ?? unmountedDrive?.label ?? locationDrive?.label ?? 'A drive');
  const placeReady = !locationBlocked && (place === 'local' ? locationDir !== null : locationDir !== null || formattedDrive !== null);
  const needs = stillNeeded({ item, nameError, mainBlocked, folders, secrets, missingLinks: missingLinks.map((l) => l.purpose), passphraseShort: locationMissingPass, place: { ready: placeReady, needsFormat: locationNeedsFormat, needsMount: locationNeedsMount, checking: candidates === null } });
  const homeDir = locationDir ?? (formattedDrive && driveDir ? `${driveDir}/${item.id}` : null);
  const typed = Object.fromEntries(Object.entries(secrets).filter(([, v]) => v !== ''));
  const inMore = [copyMode ? null : 'name', item.links.length ? 'links to other apps' : null, own && !askFolders ? 'your own folders' : null, item.operatorSecrets.some((s) => s.optional) ? 'keys and passwords you can give it' : null, 'passphrase', 'technical details'].filter(Boolean).join(', ');
  const moreText = inMore.charAt(0).toUpperCase() + inMore.slice(1);
  const install = () =>
    onStart({
      kind: 'install',
      packageId: item.id,
      name: nameTrim,
      storage,
      ...(main ? { main } : {}),
      ...tailnetReq,
      ...(canAsk ? { login: askPassword } : {}),
      ...(Object.keys(links).length ? { links } : {}),
      ...(internetPick !== internetDefault ? { internet: internetPick } : {}),
      ...(homeDir ? { location: { dir: homeDir, ...(customPass ? { passphrase } : {}) } } : {}),
      ...(Object.keys(typed).length ? { secrets: typed } : {}),
    });

  // Back on the install page, the focus goes to the row that was open. Runs after the page put it on its own name.
  const root = useRef<HTMLDivElement>(null);
  const last = useRef<Page | null>(null);
  useEffect(() => {
    if (page === 'install' && last.current) root.current?.querySelector<HTMLElement>(`[data-row="${last.current}"]`)?.focus();
    last.current = page === 'install' ? null : page;
  }, [page]);
  const toInstall = () => setPage('install');
  const back = () => setPage(page === null || page === 'install' || page === 'notes' ? null : 'install');
  const sub = () => {
    switch (page) {
      case 'place':
        return <PlacePage item={item} onBack={toInstall} place={place} setPlace={setPlace} driveDir={driveDir} setDriveDir={setDriveDir} location={location} candidates={candidates} dataCandidate={dataCandidate} devices={devices} busyDevice={busyDevice} deviceError={deviceError} mount={mount} setFormatTarget={setFormatTarget} encrypted={encrypted} customPass={customPass} />;
      case 'reach':
        return <ReachPage item={item} onBack={toInstall} onClose={onClose} addr={addr} mainChoices={mainChoices} mainSel={mainSel} setMainPick={setMainPick} reach={reach} urls={urls} offerTailnet={offerTailnet} alsoTailnet={alsoTailnet} tailnetPolicyOn={tailnetPolicyOn} setTailnetPick={setTailnetPick} />;
      case 'internet':
        return <WayOutPage item={item} onBack={toInstall} value={internetPick} byDefault={internetDefault} onPick={setInternetPick} />;
      case 'files':
        return own && <FilesPage item={item} onBack={toInstall} own={own} />;
      case 'more':
        return (
          <MorePage
            item={item}
            onBack={toInstall}
            name={copyMode ? null : { value: name, set: setName, error: nameError }}
            passphrase={{ on: customPass, setOn: setCustomPass, value: passphrase, set: setPassphrase, shown: showPass, setShown: setShowPass, make: genPassphrase }}
            links={{ instances, pick: linkSel, set: (linkId, instanceId) => setLinkPick((p) => ({ ...p, [linkId]: instanceId })) }}
            own={askFolders ? null : own}
            secrets={{ values: secrets, set: setSecrets }}
            storedAt={homeDir ? `${homeDir}/${slugName}` : 'Not known yet'}
          />
        );
      case 'install':
      case 'notes':
      case null:
        return null;
    }
  };
  return (
    <>
      <PageWindow
        title={item.name}
        small
        page={page}
        onBack={back}
        onClose={onClose}
        list={<AppPage item={item} from={from} instances={instances} copies={copies} copyable={copyable} view={installView(item, instances, 'page')} hasNotes={notes !== null} onInstall={() => setPage('install')} onNotes={() => setPage('notes')} onClose={onClose} onStart={onStart} onOpenInstance={onOpenInstance} onRemovePackage={onRemovePackage} />}
      >
        <div ref={root} className="install-pages">
          {page === 'install' && (
            <InstallPage
              item={item}
              copy={copyMode ? { copies, name, setName, error: nameError } : null}
              asks={{ folders: external.filter((c) => c.external!.required) }}
              folders={folders}
              setPicking={setPicking}
              secrets={secrets}
              setSecrets={setSecrets}
              missingLinks={missingLinks}
              addressMissing={mainBlocked}
              place={{ value: placeName, warn: candidates !== null && !placeReady }}
              encrypted={`${encrypted}. ${opens}`}
              reach={reach}
              password={{ state: canAsk ? 'choice' : item.login?.locked === 'required' ? 'required' : 'none', on: askPassword, set: setAskPassword, sub: ownLoginText(item.name, item.access), open: hasPassword ? null : openAppText(item.name, item.access) }}
              internet={{ label: internetLabel(internetPick), asked: internetPick === internetDefault && internetDefault !== 'direct' }}
              files={askFolders ? (chosenFolders.length ? (chosenFolders.length === 1 ? 'In your folder' : `In ${chosenFolders.length} folders`) : 'With the app') : null}
              more={moreText}
              next={nextStepText(item, hasPassword)}
              needs={needs}
              onOpen={setPage}
              onClose={onClose}
              onBack={() => setPage(null)}
              onInstall={install}
            />
          )}
          {page === 'notes' && notes !== null && <NotesPage item={item} onBack={() => setPage(null)} text={notes} />}
          <InPage.Provider value={`Install ${item.name}`}>{sub()}</InPage.Provider>
        </div>
      </PageWindow>
      {picking && (
        <FolderPicker
          title={`Folder for ${external.find((c) => c.id === picking)?.purpose ?? 'this app'}`}
          hint={external.find((c) => c.id === picking)?.external?.hint}
          initial={folders[picking] || null}
          onClose={() => setPicking(null)}
          onPick={(p) => {
            setFolders((f) => ({ ...f, [picking]: p }));
            setPicking(null);
          }}
        />
      )}
      {formatTarget && <FormatDriveDialog d={formatTarget} onClose={() => setFormatTarget(null)} onFormat={() => format(formatTarget.name)} />}
    </>
  );
}
