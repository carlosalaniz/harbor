// What `harbor packages try` runs for a package, and what it says no to. PURE. The containers are the ones Harbor makes:
// renderCompose (src/planner/render.ts) is the only place that knows them. Changed here: whose they are (labels) and the kind
// of processor, which Harbor fixes with the digest of the image.
import type { ComposeSource, Manifest } from '../contracts/types.js';
import { HarborError } from '../errors.js';
import { PRODUCT, TRY } from '../naming.js';
import { packageAccessOf } from '../planner/access.js';
import { PERMISSION_LABEL, permissionsOf } from '../planner/permissions.js';
import { renderCompose } from '../planner/render.js';
import type { HostCapacity } from '../planner/resources.js';
import { operatorValueProblem, plannedSecrets } from '../planner/secrets.js';
import type { EndpointAllocation } from '../state/repo.js';

export const PLATFORM = 'linux/amd64'; // what a Harbor machine is

/** Refuses an app that needs what only a Harbor machine has, before anything is started. */
export function refuseWhatNeedsHarbor(manifest: Manifest, addCommand: string): void {
  const permissions = permissionsOf(manifest);
  const reasons = [
    ...permissions.map((p) => `permission ${p.permission} for ${p.service}: ${PERMISSION_LABEL[p.permission]}`),
    ...Object.values(manifest.ports ?? {}).map((p) => `port ${p.hostPort}/${p.protocol}, open to every network (${p.purpose})`),
    ...(manifest.links ?? []).filter((l) => !l.optional).map((l) => `another app, link ${l.id}: ${l.purpose}`),
    ...(manifest.network?.requireVpn ? ["Harbor's VPN (network.requireVpn)"] : []),
  ];
  if (!reasons.length) return;
  const onlyGpu = reasons.length === permissions.length && permissions.every((p) => p.permission === 'gpu');
  throw new HarborError('UNSUPPORTED_CAPABILITY', `${manifest.metadata.name} cannot be tried here, because it needs what only a Harbor machine gives it: ${reasons.join('; ')}`, {
    details: reasons,
    nextAction: `Try it on a Harbor machine: ${addCommand}. Then install it there.${onlyGpu ? ' Or take the gpu permission out of a copy of the folder and try that: the app then runs without a graphics card.' : ''}`,
  });
}

/** Every value the app's secrets need: made up like Harbor does, or given by the author for the ones people type. */
export function trySecrets(manifest: Manifest, given: Record<string, string>, random: () => string, tryCommand: string): Record<string, string> {
  const planned = plannedSecrets(manifest);
  const typed = planned.filter((s) => s.ask);
  const how = (id: string) => `Put a value in a file and run: ${tryCommand} --secret ${id}=@<file>`;
  for (const id of Object.keys(given)) {
    if (!typed.some((s) => s.id === id)) throw new HarborError('INVALID_REQUEST', `${manifest.metadata.name} does not ask for a secret called ${id}`, { nextAction: typed.length ? `It asks for: ${typed.map((s) => s.id).join(', ')}.` : 'Leave --secret out.' });
  }
  const out: Record<string, string> = {};
  for (const s of planned) {
    const value = given[s.id];
    if (!s.ask) out[s.id] = random();
    else if (value) {
      const problem = operatorValueProblem(s, value);
      if (problem) throw new HarborError('INVALID_REQUEST', problem, { nextAction: how(s.id) });
      out[s.id] = value;
    } else if (s.ask === 'required') throw new HarborError('INVALID_REQUEST', `${manifest.metadata.name} needs a value that a person types at the install: ${s.prompt} (secret ${s.id})`, { nextAction: how(s.id) });
  }
  return out;
}

/** Where the try is not like a Harbor machine, one line each. */
export function differences(manifest: Manifest): string[] {
  const internet = manifest.network?.internet ?? 'direct';
  return [
    ...(packageAccessOf(manifest).askByDefault ? ["On a Harbor machine Harbor's own password page comes first (see access in manifest.yaml). Here the app opens at once."] : []),
    ...(manifest.links ?? []).map((l) => `The link ${l.id} to another app is empty here.`),
    ...(internet === 'direct' ? [] : [`On a Harbor machine this app starts ${internet === 'vpn' ? 'behind the VPN' : 'without internet'}. Here it has normal internet.`]),
    ...(manifest.storage ?? []).filter((s) => s.external).map((s) => `People can choose a folder for ${s.id}. Here it is empty storage.`),
  ];
}

export interface TryRender {
  manifest: Manifest;
  compose: ComposeSource;
  run: string;
  endpoints: EndpointAllocation[];
  secretValues: Record<string, string>;
  provisioned: { username: string; password: string } | null;
  builtImages: Record<string, string>;
  host: HostCapacity;
  logDriver: string | null;
  labels: Record<string, string>;
}

export const tryProject = (run: string, appId: string): string => `${TRY.projectPrefix}${run}-${appId}`;

interface Labelled {
  labels?: Record<string, string>;
  platform?: string;
}

export function renderTry(t: TryRender): { project: string; volumes: string[]; network: string; file: string } {
  const project = tryProject(t.run, t.manifest.metadata.id);
  const { model } = renderCompose({
    manifest: t.manifest,
    compose: t.compose,
    identity: { installationId: 'try', instanceId: t.run, project },
    endpoints: t.endpoints,
    secretValues: t.secretValues,
    provisioned: t.provisioned,
    builtImages: t.builtImages,
    host: t.host,
    logDriver: t.logDriver,
  });
  const ours = (x: Labelled) => {
    const others = Object.entries(x.labels ?? {}).filter(([k]) => !k.startsWith(PRODUCT.labelPrefix));
    x.labels = { ...Object.fromEntries(others), ...t.labels };
  };
  const { services, networks, volumes } = model as { services: Record<string, Labelled>; networks: { default: Labelled & { name: string } }; volumes?: Record<string, { name: string }> };
  for (const s of Object.values(services)) {
    ours(s);
    s.platform = PLATFORM;
  }
  ours(networks.default);
  return { project, volumes: Object.values(volumes ?? {}).map((v) => v.name), network: networks.default.name, file: JSON.stringify(model, null, 2) }; // JSON is YAML
}
