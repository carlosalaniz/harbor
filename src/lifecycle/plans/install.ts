import type { PlanDto, PlanRequest } from '../../contracts/api.js';
import { permissionsOf } from '../../planner/permissions.js';
import { noLoginSentence, openWarning, packageAccessOf } from '../../planner/access.js';
import { appLoginOf } from '../../planner/gate.js';
import { gpuChanges } from '../../planner/gpu.js';
import { plannedSecrets } from '../../planner/secrets.js';
import { installSettingChanges, plannedInstallSettings } from '../../planner/settings.js';
import { plannedInstallInternet } from '../../planner/internet.js';
import type { PlanProposal, PlanRow } from '../../state/repo.js';
import { HarborError } from '../../errors.js';
import { copyNote, identityFor, oneCopyNextAction, proposeName } from '../../planner/identity.js';
import { rfc3339 } from '../../util.js';
import { recoveryWordsNeeded } from '../recovery-words.js';
import type { Ctx } from '../context.js';
import { exposureUrl } from '../../exposure/urls.js';
import type { PlanHost } from './host.js';
import { exposureTarget, requiresHttps } from './address.js';
import { internetContext } from './internet.js';
import { resolveLinks, linkChanges } from './links.js';
import { isDataFolderLocation, defaultLocation, resolveInstallLocation, NOT_ENCRYPTED_WARNING } from './location.js';
import { generatedLogin, requiredLoginChanges } from './login.js';
import { planGpu, validateProspective } from './package-checks.js';
import { allocatePorts, checkFixedPorts, fixedPortChanges } from './ports.js';
import { resolveStorage } from './storage.js';

// A new app (issue #79: one file per kind of plan; what several kinds need is in the small files beside them).

export async function installPlan(ctx: Ctx, service: PlanHost, req: Extract<PlanRequest, { kind: 'install' }>, actor: string, now: Date, expiresAt: string): Promise<PlanDto> {
  const { repo, ids } = ctx;
  const pkg = ctx.packages.load(req.packageId);
  const instances = repo.listInstances();
  const taken = new Set(instances.map((i) => i.name));
  const copies = instances.filter((i) => i.packageId === pkg.id);
  if (!pkg.manifest.deployment.multiInstance && copies.length) {
    throw new HarborError('NAME_CONFLICT', `${pkg.id} does not support multiple instances`, { nextAction: oneCopyNextAction(copies, 'install') });
  }
  const proposed = proposeName(pkg.id, taken, req.name);
  if (proposed.error) throw new HarborError(req.name && taken.has(req.name) ? 'NAME_CONFLICT' : 'INVALID_REQUEST', proposed.error);
  const instanceId = ids.uuid();
  const identity = identityFor(ctx.installationId, instanceId);
  const endpoints = await allocatePorts(ctx, pkg);
  const fixedPorts = await checkFixedPorts(ctx, pkg.manifest, null);
  service.refuseUntrusted(pkg.manifest, pkg.origin, pkg.manifest.metadata.name);
  const permissions = permissionsOf(pkg.manifest);
  const gpu = await planGpu(ctx, pkg.manifest);
  // Install location (whole encrypted app on a drive): validated here so a
  // bad dir or weak passphrase never reaches Docker. The passphrase itself
  // is never stored in the plan — only the dir. The runner collects it at
  // apply time from the submitter (see submitInstallLocationSecret).
  // Default-encrypt (decision 94): the Harbor data folder (system disk,
  // not portable) encrypts with Harbor's own key — no passphrase needed,
  // silent unlock, nothing to remember. Removable drives are portable, so
  // A per-app passphrase is ALWAYS optional, on the data folder and on a
  // drive alike (decision 106). Every sealed home is already opened by the
  // Harbor recovery key, so portability never depended on the operator
  // inventing a second secret. Without one the home takes the same shape
  // as a data-folder home: a Harbor-generated secret nobody ever types,
  // the machine wrapping for silent unlock here, and the Harbor card for
  // anywhere else. A passphrase is what you choose when you want to open
  // ONE app on a machine that does not hold this Harbor's card, or to hand
  // a single app over along with its drive.
  let location: PlanProposal['location'] = null;
  // Issue #70: nothing said about the place = encrypted in the Harbor data folder, whoever asks. Only an
  // explicit null (the CLI's --unencrypted) installs on plain Docker volumes.
  if (req.location !== null) {
    const dir = resolveInstallLocation(ctx, service, req.location?.dir ?? defaultLocation(ctx, service, pkg.id), instances, pkg.id);
    const pass = req.location?.passphrase;
    if (pass === undefined || pass === '') {
      // Decision 120: a default-key home must get this machine's wrapping or it would open only with
      // the recovery key after its next lock. The key is in memory only after a password login since
      // the daemon started; a remembered session after a restart/self-update does not unseal it.
      if (!ctx.machineKey.unlocked) throw new HarborError('MACHINE_KEY_LOCKED', 'Harbor restarted since your last login, so its key for encrypted apps is locked', { nextAction: 'Type your password to unlock this machine\'s key (the console asks; or run harbor account unlock), then install again.' });
      location = { dir, defaultKey: true };
    } else {
      if (typeof pass !== 'string' || pass.length < 8) throw new HarborError('INVALID_REQUEST', 'the app encryption passphrase must be at least 8 characters', { nextAction: 'Choose a passphrase (or a generated recovery key) of 8+ characters, or install without one and rely on your Harbor recovery key.' });
      if (pass.length > 256) throw new HarborError('INVALID_REQUEST', 'the app encryption passphrase must be at most 256 characters');
      location = { dir };
    }
  }
  const locationOnDrive = location !== null && !isDataFolderLocation(ctx, service, location.dir);
  const storage = resolveStorage(ctx, service, pkg, identity, req.storage ?? {}, instances);
  const links = resolveLinks(ctx, service, pkg.manifest, identity, req.links ?? {}, { selfId: null });
  // Main address (decision 116): apps that need a secure browser context get an HTTPS one in LAN
  // mode — HTTPS LAN, the tailnet or a domain. Refused here, before anything is pulled.
  const mainEndpoint = endpoints.find((e) => e.id === pkg.manifest.ui.primaryEndpoint) ?? endpoints[0]!;
  const mainWarnings: string[] = [];
  // Harbor's password goes in front of an app that does not always ask itself, unless the request says no
  const appLogin = appLoginOf(pkg.manifest, {});
  const wantsLogin = req.login ?? packageAccessOf(pkg.manifest).askByDefault;
  const gatedHere = (endpointId: string): boolean => Boolean(appLogin && (wantsLogin || appLogin.locked === 'required') && appLogin.endpoints.includes(endpointId));
  let mainExposure: PlanProposal['exposure'];
  if (req.main) {
    const t = await exposureTarget(ctx, req.main.via, mainEndpoint, pkg, pkg.manifest.metadata.name, { ...(req.main.via === 'public' ? { hostname: req.main.hostname } : {}), gated: gatedHere(mainEndpoint.id), installing: true }, mainWarnings, endpoints.map((e) => e.hostPort));
    if (repo.exposureByAddress(req.main.via, t.hostname, t.port)) throw new HarborError('NAME_CONFLICT', `${exposureUrl({ via: req.main.via, hostname: t.hostname, port: t.port })} is already used by another app`);
    mainExposure = { endpointId: mainEndpoint.id, via: req.main.via, hostname: t.hostname, port: t.port, protection: t.protection, makePrimary: true };
  } else if (requiresHttps(pkg) && ctx.config.lan.enabled && !service.httpsEnabled()) {
    throw new HarborError('INVALID_STATE', `${pkg.manifest.metadata.name} needs HTTPS: browsers block what it needs on a plain http:// address`, { nextAction: 'Turn on secure addresses in Who can open my apps → At home, or install it with Tailscale or one of your domains as its main address.' });
  }
  // decision 186: Also on Tailscale; a tailnet main address already is one
  const alsoTailnet = mainExposure?.via === 'tailnet' ? undefined : req.tailnet;
  const tailnet = await service.tailnetAll.installNote(alsoTailnet);
  const internetPlan = plannedInstallInternet(pkg.manifest, proposed.name, req.internet, internetContext(ctx));
  const installLogin = wantsLogin ? generatedLogin(pkg.manifest, pkg.manifest.metadata.name, {}) : null;
  const appName = pkg.manifest.metadata.name;
  const own = packageAccessOf(pkg.manifest).ownLogin;
  const openPage = gatedHere(mainEndpoint.id) ? null : openWarning(pkg.manifest, appName);
  const proposal: PlanProposal = {
    packageId: pkg.id,
    revision: pkg.revision,
    name: proposed.name,
    project: identity.project,
    endpoints,
    ports: fixedPorts,
    permissions,
    ...(gpu ? { gpu } : {}),
    storage,
    location,
    secrets: plannedSecrets(pkg.manifest),
    links,
    ...(pkg.manifest.settings?.length ? { settings: plannedInstallSettings(pkg.manifest) } : {}),
    internet: internetPlan.internet,
    ...(alsoTailnet !== undefined ? { tailnet: alsoTailnet } : {}),
    ...(tailnet.publishes || mainExposure?.via === 'tailnet' ? { onTailnet: true } : {}),
    ...(installLogin ? { login: installLogin.proposal } : packageAccessOf(pkg.manifest).askByDefault ? { withoutLogin: true } : {}),
    changes: [
      `Install ${pkg.manifest.metadata.name} (${pkg.id} revision ${pkg.revision}) as instance "${proposed.name}"`,
      `Create Compose project ${identity.project} with a private bridge network`,
      ...endpoints.map((e) => `Publish endpoint ${e.id}: 127.0.0.1:${e.hostPort} -> ${e.service}:${e.containerPort}`),
      ...requiredLoginChanges(pkg.manifest),
      ...(installLogin?.changes ?? []),
      ...fixedPortChanges(fixedPorts, permissions),
      ...(gpu ? gpuChanges(pkg.manifest, gpu) : []),
      ...(location
        ? [
            location.defaultKey
              ? `Install the whole app sealed at ${location.dir}/ (manifest.json + vault/ + volumes/); this machine unlocks it when you log in, and your Harbor recovery key opens it on any other machine`
              : `Install the whole app sealed at ${location.dir}/ (manifest.json + vault/ + volumes/); its own passphrase opens it on any Harbor machine, and your Harbor recovery key does too`,
          ]
        : []),
      ...storage.map((s) => (s.hostPath ? `Use your folder ${s.hostPath} for ${s.purpose}${s.readOnly ? ' (read-only)' : ''}; Harbor never deletes it` : `Create retained volume ${s.volumeName} (${s.purpose})`)),
      ...(pkg.manifest.secrets ?? []).map((s) => (s.source === 'operator' ? `Store the value you provide for ${s.id} (${s.prompt ?? s.id}) as a retained secret${s.optional ? ' (optional)' : ''}` : `Generate retained secret ${s.id} (${s.bytes ?? 32} bytes)`)),
      ...linkChanges(links, pkg.manifest.metadata.name),
      ...installSettingChanges(pkg.manifest),
      ...internetPlan.changes,
      ...(mainExposure ? [`Publish it at ${exposureUrl(mainExposure)} and make that its main address`] : []),
      ...Object.values(pkg.release.images).map((i) => `Pull image ${i.reference} (${i.tag})`),
      ...Object.entries(pkg.release.builds ?? {}).map(([svc, b]) => `Build ${svc} from source at commit ${b.commit.slice(0, 12)} (${b.tag})`),
    ],
    warnings: [
      ...mainWarnings,
      // a public address already said it, with its host name
      ...(openPage && mainExposure?.via !== 'public' ? [openPage] : []),
      ...internetPlan.warnings,
      ...(Object.keys(pkg.release.builds ?? {}).length ? ['Parts of this app are built from source on this machine; their provenance is the git commit, not a registry digest.'] : []),
      ...(pkg.release.qualification.status !== 'passed' ? [pkg.origin === 'local' ? 'This is your own uploaded app; it has not had the install test that catalog apps get.' : pkg.release.qualification.status === 'blocked' ? 'The install test of this app failed in the catalog.' : 'This app has not had its install test yet.'] : []),
      ...(pkg.manifest.defaultCredentials ? [`This app ships with a default login (${pkg.manifest.defaultCredentials.username}); change it right after the first sign-in.`] : []),
      // a passphrase of its own is the one way the data can be lost for good: that stays a warning
      ...(location && !location.defaultKey ? ['Lose both its passphrase and your Harbor recovery key and the data is gone.'] : []),
      ...(location ? [] : [NOT_ENCRYPTED_WARNING]),
      // an app's backup holds its home only; a folder of the operator's own is theirs to back up
      ...storage.filter((s) => s.hostPath).map((s) => `Your folder ${s.hostPath} is not part of Harbor's backups. Back it up yourself.`),
      ...(location && recoveryWordsNeeded(repo) ? ['The Harbor password was reset, and Harbor does not have your 12 recovery words since then. They open this app only after you type them once in Settings → Recovery key.'] : []),
      // decision 177: the policy publishes it as soon as it answers, before anyone has created its account
      ...(tailnet.publishes && mainExposure?.via !== 'tailnet' && !gatedHere(mainEndpoint.id) && (own === 'first-visitor' || pkg.manifest.defaultCredentials) ? [`${alsoTailnet ? 'Also on Tailscale' : 'Every app on Tailscale is on'}: ${appName}'s ${own === 'first-visitor' ? 'first-run page (the first visitor creates the account)' : 'default login'} is reachable from every device on your tailnet once it runs. ${own === 'first-visitor' ? 'Create its account' : 'Change that login'} right after install, or switch its Tailscale address off on the app's page while it installs.`] : []),
    ],
    // decision 157: the plain facts (how it opens, what happens next) read as notes, not amber warnings
    notes: [
      // decision 170: a second copy says so first, in the install page's words
      ...[copyNote(pkg.manifest.metadata.name, proposed.name, { active: copies.filter((i) => i.installState !== 'retained').length, removed: copies.filter((i) => i.installState === 'retained').length })].filter((n): n is string => n !== null),
      ...(location
        ? [
            location.defaultKey ? 'Encrypted — unlocks automatically when you sign in. Your Harbor recovery key opens it on another machine.' : 'Encrypted with its own passphrase, which also opens it on another Harbor machine.',
            ...(locationOnDrive ? ['Unplug the drive and the app pauses until it is back.'] : []),
          ]
        : []),
      ...(installLogin && noLoginSentence(pkg.manifest, appName) ? [`${noLoginSentence(pkg.manifest, appName)} So Harbor asks for a password in front of it.`] : []),
      ...(own === 'first-visitor' ? [`After install you'll create your ${appName} account; Harbor does not create it.`] : pkg.manifest.setup ? [`After install, finish the first-run steps inside ${appName}.`] : []),
      ...(pkg.manifest.access?.keepPrivate ? [`${appName}'s package says to keep it off the internet: Harbor will not give it a public address.`] : []),
      // decision 177: the every-app Tailscale policy publishes it after it starts (through its own plan)
      ...(mainExposure?.via === 'tailnet' ? [] : [tailnet.note].filter((n): n is string => n !== null)),
    ],
    releaseHashes: pkg.hashes,
    ...(mainExposure ? { exposure: mainExposure } : {}),
  };
  await validateProspective(ctx, pkg, identity, endpoints);
  const plan: Omit<PlanRow, 'consumedOperationId'> = { id: ids.uuid(), actor, kind: 'install', instanceId, proposal, expectedGeneration: 0, createdAt: rfc3339(now), expiresAt };
  repo.insertPlan(plan);
  return service.plan(plan.id);
}
