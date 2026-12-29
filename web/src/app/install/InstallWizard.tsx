import { useEffect, useId, useState } from 'react';
import type { AddressOptionsDto, CatalogItemDto, HostStorageDto, InstanceSummary } from '../../../../src/contracts/api';
import { api } from '../../api';
import { nextStepText } from '../access-text';
import { linkCandidates } from '../app-links';
import { Dialog, FolderPicker, copiesOf } from '../components';
import { defaultCopyName, installView, nameProblem } from '../copies';
import { DefaultLogin } from '../DefaultLogin';
import { FormatDriveDialog } from '../FormatDriveDialog';
import type { InternetMode } from '../internet-text';
import { PackageNotes } from '../ReadmeView';
import type { Action } from '../store';
import { AccessStep } from './AccessStep';
import { AdvancedStep } from './AdvancedStep';
import { AppIntro } from './AppIntro';
import { CopyNotice, RemovedCopyNotice } from './CopyNotice';
import { InstalledCopies } from './InstalledCopies';
import { InternetStep } from './InternetStep';
import { LinksStep } from './LinksStep';
import { chosenLocation } from './location';
import { FilesStep, OwnFolderChoices } from './OwnFolders';
import { freeBytes } from './sizes';
import { StorageStep } from './StorageStep';

// Which of the page's choices are open (behind "Change").
export type Changing = { storage: boolean; access: boolean; internet: boolean };

// An app's page in the Store: everything the operator picks lives here, so nothing typed is lost when a part of the
// page closes; the parts themselves, in the order they show, are the components next to this file.
export function InstallWizard({ item, instances = [], installed = 0, mode: startMode = 'page', onClose, onStart, onRemovePackage, onOpenInstance }: { item: CatalogItemDto; instances?: InstanceSummary[]; installed?: number; mode?: 'page' | 'copy'; onClose: () => void; onStart: (a: Action) => void; onRemovePackage?: () => void; onOpenInstance?: (i: InstanceSummary) => void }) {
  // Decision 170: an installed app's page opens the copy you have; "Add another copy…" (copyable apps only)
  // turns it into the install page, which says it is a separate copy and asks for its name (prefilled
  // with the name the daemon proposes, e.g. immich-2).
  const copies = copiesOf(item.id, instances);
  const copyable = item.multiInstance !== false;
  const [mode, setMode] = useState<'page' | 'copy'>(startMode);
  const view = installView(item, instances, mode);
  // 'reinstall': a one-copy app whose only copy was removed with its data kept — its page brings that copy
  // back instead of offering an install the daemon refuses (decision 170: no dead buttons)
  const appPage = view === 'page' || view === 'reinstall';
  const copyMode = view === 'copy';
  const [name, setName] = useState(() => (copies.active.length > 0 ? defaultCopyName(item, instances) : ''));
  const nameTrim = name.trim();
  // the same check, shown next to whichever name field is on screen (the copy notice, or Advanced)
  const nameError = nameProblem(name, instances, copyMode);
  const nameBlocked = nameError !== null;
  // Decision 126: which installed app satisfies each link ('' = none, optional links only).
  const [linkPick, setLinkPick] = useState<Record<string, string>>({});
  const linkSel = (l: CatalogItemDto['links'][number]) => linkPick[l.id] ?? (l.optional ? '' : (linkCandidates(l, instances)[0]?.id ?? ''));
  const links = Object.fromEntries(item.links.filter((l) => linkSel(l)).map((l) => [l.id, { instanceId: linkSel(l) }]));
  const missingLink = item.links.some((l) => !l.optional && !linkSel(l));
  const [gallery, setGallery] = useState<number | null>(null); // decision 164: the enlarged screenshot, if any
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
  const mainChoices: { id: string; label: string; ok: boolean }[] = addr
    ? [
        { id: 'local', label: addr.local.kind === 'loopback' ? 'This machine only' : `Your home network — ${addr.local.kind}://${addr.local.host}`, ok: localOk },
        ...(addr.tailnet ? [{ id: 'tailnet', label: `Tailscale — https://${addr.tailnet.hostname}`, ok: true }] : []),
        ...(item.access?.keepPrivate ? [] : addr.domains).map((d) => ({ id: `public:${d}`, label: `Your domain — https://${d}`, ok: true })),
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
  const missingRequired = external.some((c) => c.external!.required && !(folders[c.id] ?? '').trim());
  const storage = Object.fromEntries(Object.entries(folders).filter(([, v]) => v.trim()).map(([k, v]) => [k, { hostPath: v.trim() }]));
  // The enforced package dir: <candidate>/<packageId>. The home itself
  // (<dir>/<instanceName>) is created at apply time from the planned name,
  // so the instance name is NOT part of the dir (the wizard cannot know the
  // unique -2 suffix before planning). The preview below shows the full home
  // path for honesty; only the package dir is sent.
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
  const { driveCandidate, formattedDrive, locationNeedsFormat, locationBlocked } = location;
  const locationDir = place === 'local' ? (dataCandidate ? `${dataCandidate.dir}/${item.id}` : null) : driveCandidate ? `${driveCandidate.dir}/${item.id}` : null;
  const locationHome = locationDir ? `${locationDir}/${slugName}` : null;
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
  // Decision 148: summaries in plain words, the choices behind "Change", everything that can wait
  // (name, own passphrase, own folders, versions) behind "Advanced".
  const [changing, setChanging] = useState<Changing>({ storage: false, access: false, internet: false });
  // decision 184: internet access; the package's default unless the operator picks another
  const internetDefault: InternetMode = item.internet ?? 'direct';
  const [internetPick, setInternetPick] = useState<InternetMode>(internetDefault);
  const [howOpen, setHowOpen] = useState(false);
  const sectionId = useId();
  const optionalFolders = external.filter((c) => !c.external!.required);
  // apps about your own films, music or documents ask for the folder up front; for the others it is an option (#60)
  const askFolders = ['media', 'files'].includes(item.presentation.category);
  const canAsk = item.login?.locked === null;
  const hasPassword = item.login?.locked === 'required' || (canAsk && askPassword);
  // decision 195: an app behind Harbor's password has no account to create at the door
  const nextStep = nextStepText(item, hasPassword);
  const ownFolderChoices = optionalFolders.length > 0 ? <OwnFolderChoices optionalFolders={optionalFolders} folders={folders} setFolders={setFolders} setPicking={setPicking} /> : null;
  return (
    <Dialog title={item.name} onClose={onClose} wide>
      {copyMode && <CopyNotice item={item} copies={copies} name={name} setName={setName} nameTrim={nameTrim} nameError={nameError} nameBlocked={nameBlocked} />}
      {!appPage && !copyMode && copies.removed.length > 0 && copyable && <RemovedCopyNotice item={item} copies={copies} onOpenInstance={onOpenInstance} />}
      <AppIntro item={item} gallery={gallery} setGallery={setGallery} />
      {item.availability === 'available' && <PackageNotes id={item.id} name={item.name} />}
      {appPage ? (
        <InstalledCopies item={item} instances={instances} copies={copies} copyable={copyable} view={view} sectionId={sectionId} onAddCopy={() => setMode('copy')} onClose={onClose} onStart={onStart} onOpenInstance={onOpenInstance} />
      ) : (
        <>
          {item.defaultCredentials && <DefaultLogin creds={item.defaultCredentials} />}
          <StorageStep
            item={item}
            sectionId={sectionId}
            place={place}
            setPlace={setPlace}
            driveDir={driveDir}
            setDriveDir={setDriveDir}
            location={location}
            candidates={candidates}
            dataCandidate={dataCandidate}
            devices={devices}
            busyDevice={busyDevice}
            deviceError={deviceError}
            mount={mount}
            setFormatTarget={setFormatTarget}
            external={external}
            folders={folders}
            setPicking={setPicking}
            customPass={customPass}
            howOpen={howOpen}
            setHowOpen={setHowOpen}
            changing={changing}
            setChanging={setChanging}
          />
          {askFolders && ownFolderChoices && <FilesStep item={item} sectionId={sectionId} ownFolderChoices={ownFolderChoices} />}
          <AccessStep
            item={item}
            sectionId={sectionId}
            addr={addr}
            mainChoices={mainChoices}
            mainSel={mainSel}
            setMainPick={setMainPick}
            mainBlocked={mainBlocked}
            onClose={onClose}
            offerTailnet={offerTailnet}
            alsoTailnet={alsoTailnet}
            tailnetPolicyOn={tailnetPolicyOn}
            setTailnetPick={setTailnetPick}
            askPassword={askPassword}
            setAskPassword={setAskPassword}
            hasPassword={hasPassword}
            changing={changing}
            setChanging={setChanging}
          >
            <InternetStep item={item} sectionId={sectionId} internetDefault={internetDefault} internetPick={internetPick} setInternetPick={setInternetPick} changing={changing} setChanging={setChanging} />
          </AccessStep>
          {item.links.length > 0 && <LinksStep item={item} instances={instances} linkSel={linkSel} linkPick={linkPick} setLinkPick={setLinkPick} />}
          <AdvancedStep
            item={item}
            copyMode={copyMode}
            name={name}
            setName={setName}
            nameError={nameError}
            nameBlocked={nameBlocked}
            customPass={customPass}
            setCustomPass={setCustomPass}
            passphrase={passphrase}
            setPassphrase={setPassphrase}
            showPass={showPass}
            setShowPass={setShowPass}
            genPassphrase={genPassphrase}
            ownFolderChoices={askFolders ? null : ownFolderChoices}
            storedAt={locationHome ?? (formattedDrive && driveDir ? `${driveDir}/${item.id}/${slugName}` : '…')}
            installed={installed}
            onRemovePackage={onRemovePackage}
          />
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
          <p className="next-step muted small">{nextStep}</p>
          <div className="row end">
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              className="btn primary"
              disabled={item.availability !== 'available' || nameBlocked || mainBlocked || missingRequired || missingLink || locationMissingPass || locationBlocked || (place === 'local' && !locationDir) || (place === 'external' && !locationDir && !formattedDrive)}
              onClick={() => onStart({ kind: 'install', packageId: item.id, name: nameTrim, storage, ...(main ? { main } : {}), ...tailnetReq, ...(canAsk ? { login: askPassword } : {}), ...(Object.keys(links).length ? { links } : {}), ...(internetPick !== internetDefault ? { internet: internetPick } : {}), ...(locationDir ? (customPass ? { location: { dir: locationDir, passphrase } } : { location: { dir: locationDir } }) : formattedDrive && driveDir ? (customPass ? { location: { dir: `${driveDir}/${item.id}`, passphrase } } : { location: { dir: `${driveDir}/${item.id}` } }) : {}) })}
              aria-label={`Install ${item.name} now`}
              title={nameError ? nameError : locationBlocked ? (locationNeedsFormat ? 'This drive needs formatting as ext4 first' : 'Mount the drive before installing') : locationMissingPass ? 'The encryption passphrase needs 8+ characters' : undefined}
            >
              Install
            </button>
          </div>
        </>
      )}
      {formatTarget && (
        <FormatDriveDialog d={formatTarget} onClose={() => setFormatTarget(null)} onFormat={() => format(formatTarget.name)} />
      )}
    </Dialog>
  );
}
