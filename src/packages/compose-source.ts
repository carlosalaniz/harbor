import { COMPOSE_SOURCE_SCHEMA, HEALTHCHECK_BOUNDS } from '../contracts/compose.schema.js';
import { INTERPOLATION_RE, parseDuration } from '../contracts/patterns.js';
import type { ComposeSource } from '../contracts/types.js';
import { compile } from '../contracts/validate.js';
import { packageResourceProblems } from '../planner/resources.js';
import { packageError, schemaProblems, type Path, type Problem } from './problems.js';

// Keys that are explicitly unsupported get a clearer capability error than a generic schema failure.
// `build` left this list in round 9 (decision 80): git-sourced packages may build from source;
// zip uploads are still refused in the import pipeline before validation.
// `command` left it in decision 123: an argument array run inside the container (same rights as the
// image's own CMD); `entrypoint` stays out, so the image decides what runs first.
const FORBIDDEN_SERVICE_KEYS = new Set([
  'container_name', 'ports', 'restart', 'env_file', 'configs', 'secrets', 'extends', 'include',
  'entrypoint', 'network_mode', 'pid', 'ipc', 'uts', 'userns_mode', 'devices', 'cap_add', 'cap_drop',
  'privileged', 'security_opt', 'sysctls', 'networks', 'volumes_from', 'user', 'labels', 'logging', 'deploy',
  'links', 'external_links', 'expose', 'dns', 'extra_hosts', 'tmpfs', 'ulimits', 'cgroup_parent', 'runtime',
  'platform', 'pull_policy', 'profiles', 'develop', 'stdin_open', 'tty', 'working_dir', 'hostname', 'domainname',
  'init', 'stop_signal', 'stop_grace_period', 'shm_size', 'oom_kill_disable',
  // decision 205: `cpu_shares`, `cpus` and `mem_limit` are accepted (bounded); the rest of the resource keys are not
  'cpu_quota', 'cpu_period', 'cpuset', 'cpu_count', 'cpu_percent', 'cpu_rt_runtime', 'cpu_rt_period', 'memswap_limit', 'mem_reservation', 'mem_swappiness', 'pids_limit', 'blkio_config',
  // decision 179: only Harbor's renderer hands out a graphics card (`permissions: [gpu]`)
  'group_add', 'device_cgroup_rules', 'gpus',
]);
// What to do instead, for the keys a docker-compose.yml usually has.
const INSTEAD: Record<string, string> = {
  ports: 'remove it and name the port under endpoints in manifest.yaml; Harbor publishes it',
  restart: 'remove it; Harbor restarts apps itself',
  container_name: 'remove it; Harbor names the containers',
  env_file: 'write the values under environment (a password goes under secrets in manifest.yaml)',
  entrypoint: 'use command; the image decides what starts first',
  networks: 'remove it; the services of an app reach each other by their names',
  hostname: 'remove it; the services of an app reach each other by their names',
  links: 'remove it; the services of an app reach each other by their names',
  expose: 'remove it; the services of an app reach each other by their names',
  privileged: 'see permissions in manifest.yaml',
  cap_add: 'see permissions in manifest.yaml',
  devices: 'see permissions in manifest.yaml',
  security_opt: 'remove it; Harbor adds no-new-privileges itself, see hardening in manifest.yaml',
  pids_limit: 'remove it; Harbor sets a limit itself, see hardening in manifest.yaml',
  logging: 'remove it; Harbor limits the size of the logs itself',
  deploy: 'use cpus and mem_limit for limits, and permissions in manifest.yaml for the graphics card',
};
const FORBIDDEN_ROOT_KEYS = new Set(['networks', 'configs', 'secrets', 'include', 'name', 'version', 'x-harbor']);

export function validateComposeSource(value: unknown, label = 'compose.yaml'): ComposeSource {
  const refuse = (at: Path, text: string) => packageError(label, value, [{ at, text }], 'UNSUPPORTED_CAPABILITY');
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const root = value as Record<string, unknown>;
    for (const k of Object.keys(root)) {
      if (FORBIDDEN_ROOT_KEYS.has(k)) throw refuse([k], `top-level '${k}' is not supported in packages${k === 'version' || k === 'name' ? '; remove the line' : ''}`);
    }
    const services = root['services'];
    if (services && typeof services === 'object' && !Array.isArray(services)) {
      for (const [svc, def] of Object.entries(services as Record<string, unknown>)) {
        if (def && typeof def === 'object' && !Array.isArray(def)) {
          for (const k of Object.keys(def)) {
            if (FORBIDDEN_SERVICE_KEYS.has(k)) {
              throw refuse(['services', svc, k], `service ${svc} uses unsupported key '${k}'${INSTEAD[k] ? `: ${INSTEAD[k]}` : ''}`);
            }
          }
          const shell = shellCheckProblem(svc, (def as { healthcheck?: { test?: unknown } | null }).healthcheck?.test);
          if (shell) throw packageError(label, value, [{ at: ['services', svc, 'healthcheck', 'test'], text: shell }]);
          const vols = (def as Record<string, unknown>)['volumes'];
          if (Array.isArray(vols)) {
            for (const [i, v] of vols.entries()) {
              const at = ['services', svc, 'volumes', i];
              if (typeof v === 'string') throw refuse(at, `service ${svc} uses short-form volume syntax; use long form with type: volume${longForm(v)}`);
              const t = (v as { type?: unknown })?.type;
              if (t === 'bind') throw refuse(at, `service ${svc} uses a host bind mount; use a volume, and storage.external in manifest.yaml to let people pick a folder`);
              if (t && t !== 'volume') throw refuse(at, `service ${svc} uses unsupported mount type ${String(t)}`);
            }
          }
        }
      }
    }
    const volumes = root['volumes'];
    if (volumes && typeof volumes === 'object' && !Array.isArray(volumes)) {
      for (const [name, def] of Object.entries(volumes as Record<string, unknown>)) {
        if (def && typeof def === 'object') {
          for (const k of Object.keys(def as object)) {
            if (k === 'external') throw refuse(['volumes', name, k], `volume ${name} declares external; Harbor owns volume identity`);
            if (k === 'name') throw refuse(['volumes', name, k], `volume ${name} declares a custom name`);
            if (k === 'driver' || k === 'driver_opts') throw refuse(['volumes', name, k], `volume ${name} declares a driver`);
          }
        }
      }
    }
  }

  const validate = compile<ComposeSource>(COMPOSE_SOURCE_SCHEMA);
  if (!validate(value)) throw packageError(label, value, schemaProblems(value, COMPOSE_SOURCE_SCHEMA, validate.errors));
  const compose = value;

  const found: Problem[] = [];
  for (const [svc, def] of Object.entries(compose.services)) {
    const problems = { push: (text: string, ...at: string[]) => void found.push({ at: ['services', svc, ...at], text }) };
    // image XOR build (schema cannot express it under AJV strict mode)
    if (def.image === undefined && def.build === undefined) problems.push(`service ${svc} needs image or build`);
    if (def.image !== undefined && def.build !== undefined) problems.push(`service ${svc} declares both image and build; pick one`, 'build');
    for (const [k, v] of Object.entries(def.environment ?? {})) {
      if (INTERPOLATION_RE.test(v)) problems.push(`service ${svc} environment ${k} contains an interpolation expression ($); write the value itself`, 'environment', k);
    }
    if (def.image !== undefined && INTERPOLATION_RE.test(def.image)) problems.push(`service ${svc} image contains an interpolation expression ($); write the value itself`, 'image');
    const hc = def.healthcheck;
    if (hc?.disable) {
      if (Object.keys(hc).length > 1) problems.push(`service ${svc} healthcheck disable: true stands alone (no test or timings)`, 'healthcheck');
    } else if (hc) {
      if (!hc.test) problems.push(`service ${svc} healthcheck needs a test (or disable: true)`, 'healthcheck');
      for (const part of hc.test ?? []) if (INTERPOLATION_RE.test(part)) problems.push(`service ${svc} healthcheck contains an interpolation expression ($); write the value itself`, 'healthcheck', 'test');
      const check = (name: string, raw: string | undefined, bounds: { min: number; max: number }) => {
        if (raw === undefined) return;
        const ms = parseDuration(raw);
        if (ms === null || ms < bounds.min || ms > bounds.max) problems.push(`service ${svc} healthcheck ${name} ${raw} is outside ${bounds.min}ms..${bounds.max}ms`, 'healthcheck', name);
      };
      check('interval', hc.interval, HEALTHCHECK_BOUNDS.intervalMs);
      check('timeout', hc.timeout, HEALTHCHECK_BOUNDS.timeoutMs);
      check('start_period', hc.start_period, HEALTHCHECK_BOUNDS.startPeriodMs);
    }
    for (const text of packageResourceProblems(svc, def)) problems.push(text, /cpu_shares|cpus|mem_limit/.exec(text)![0]);
    const targets = new Set<string>();
    for (const m of def.volumes ?? []) {
      if (m.target.includes('/../') || m.target.endsWith('/..')) problems.push(`service ${svc} mount target ${m.target} contains traversal`, 'volumes');
      if (targets.has(m.target)) problems.push(`service ${svc} mounts ${m.target} twice`, 'volumes');
      targets.add(m.target);
    }
  }
  if (found.length) throw packageError(label, value, found);
  return compose;
}

const longForm = (short: string): string => {
  const [source, target] = short.split(':');
  return target && /^[a-z][a-z0-9-]*$/.test(source!) ? `, here {type: volume, source: ${source}, target: ${target}}` : '';
};

// A check written for a shell (`CMD-SHELL`, or plain text) runs with `sh -c` inside the container. Harbor takes one form
// only, so the answer is that form of the same check: every Harbor accepts it.
function shellCheckProblem(svc: string, test: unknown): string | null {
  const where = `service ${svc} healthcheck test`;
  const list = Array.isArray(test) ? (test as unknown[]) : null;
  if (list?.[0] === 'NONE') return `${where}: to switch the image's own check off, write healthcheck: {disable: true}`;
  const command = typeof test === 'string' ? test : list?.[0] === 'CMD-SHELL' ? list.slice(1).join(' ') : null;
  if (!command?.trim()) return null;
  const variables = INTERPOLATION_RE.test(command) ? ', with the values themselves instead of $ variables' : '';
  return `${where} must be a list that starts with CMD. Write the same check as: test: [CMD, sh, -c, ${JSON.stringify(command)}]${variables}`;
}
