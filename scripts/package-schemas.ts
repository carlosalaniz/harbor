// The JSON Schemas app authors use in their editor (issue #73): docs/schemas/{manifest,compose,release}.schema.json.
// `pnpm openapi` writes them from the schemas the daemon checks packages with (src/contracts/*.schema.ts), plus one
// sentence per field from the lists below. A field without a sentence stops here, so a new one is always explained.
import path from 'node:path';
import { COMPOSE_SOURCE_SCHEMA } from '../src/contracts/compose.schema.js';
import { MANIFEST_SCHEMA } from '../src/contracts/manifest.schema.js';
import { IMAGE_REF_PATTERN } from '../src/contracts/patterns.js';
import { RELEASE_SCHEMA } from '../src/contracts/release.schema.js';
import { patternWords } from '../src/packages/problems.js';

type Schema = Record<string, unknown>;
export const SCHEMA_DIR = path.join(path.resolve(import.meta.dirname, '..'), 'docs', 'schemas');

// Authors write tags; Harbor turns them into digests when it takes the package (the daemon's own schema sees only those).
const AUTHOR_IMAGE_PATTERN = IMAGE_REF_PATTERN.replace('@sha256:[a-f0-9]{64}$', '(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(@sha256:[a-f0-9]{64})?$');

// "*" stands for a name the author chooses, "[]" for an entry of a list.
const MANIFEST: Record<string, string> = {
  apiVersion: 'The version of the package format.',
  kind: 'Application, for an app.',
  metadata: 'What the app is called.',
  'metadata.id': 'The id of the app. It must not be the id of an app in the official App Store, and it never changes.',
  'metadata.name': 'The name people see.',
  'metadata.description': 'One or two sentences about what the app does.',
  defaultCredentials: 'Only if the image comes with a fixed first login. Shown with the advice to change it.',
  'defaultCredentials.username': 'The user name of the fixed first login.',
  'defaultCredentials.password': 'The password of the fixed first login.',
  'defaultCredentials.note': 'Where to change it.',
  hooks: 'Commands Harbor runs inside a container.',
  'hooks.afterStart': 'Runs after every start and every change of address. For apps that check the address they are opened at.',
  'hooks.afterStart.service': 'The service the command runs in.',
  'hooks.afterStart.user': 'The user inside the container; the default user of the image if left out.',
  'hooks.afterStart.command': 'The command, as a list. It can read HARBOR_ADDRESSES, HARBOR_PROXIES and HARBOR_URL, and must be safe to run again.',
  'hooks.afterStart.timeoutSeconds': 'How long the command may take.',
  provisionedCredentials: 'Harbor makes the first administrator of the app: it generates a password and hands it over in environment variables.',
  'provisionedCredentials.service': 'The service that reads the variables.',
  'provisionedCredentials.passwordEnv': 'The variable that gets the generated password.',
  'provisionedCredentials.usernameEnv': 'The variable that gets the user name.',
  'provisionedCredentials.username': 'The user name; admin if left out. Needed when the image has a fixed name and no variable for it.',
  'provisionedCredentials.note': 'Shown beside the login after the install.',
  'provisionedCredentials.label': 'What the login is called when it is shown.',
  release: 'Which release of the package this is.',
  'release.revision': 'Raise it (2, 3, …) with every change of the package: a higher one is what makes an update.',
  'release.version': 'The version of the app that people see. If left out: the version of the main image.',
  'release.minHarbor': 'The oldest Harbor release this package works on. Needed when it uses a field that a later release added.',
  deployment: 'How the app runs.',
  'deployment.compose': 'Always compose.yaml.',
  'deployment.multiInstance': 'true: a machine may have more than one copy. false: only one.',
  'deployment.services': 'Every service of compose.yaml: application, or infrastructure for a database or a cache.',
  endpoints: 'The ports of the app that people or other programs open. Harbor gives each one an address.',
  'endpoints.*.service': 'The service of compose.yaml that answers.',
  'endpoints.*.containerPort': 'The port the app listens on inside its container.',
  'endpoints.*.scheme': 'Always http: Harbor adds https.',
  'endpoints.*.exposure': 'Always direct.',
  'endpoints.*.browserContext': 'secure if the app works better over https (camera, clipboard, install as an app); ordinary if not.',
  'endpoints.*.httpsRequired': 'true only if the app does not work at all over plain http.',
  'endpoints.*.kind': 'web: a page people open. api: for other programs; Harbor shows its address but no Open button.',
  'endpoints.*.cookies': "shared: Harbor leaves this app's cookies as they are. Rarely needed. minHarbor 0.32.0.",
  'endpoints.*.login': "required: Harbor's own login page is always in front. never: it cannot be turned on. minHarbor 0.41.0.",
  'endpoints.*.advertise': 'Announce this port on the home network, so that devices find it. minHarbor 0.44.0.',
  'endpoints.*.advertise.type': 'The service type, such as _http._tcp.',
  'endpoints.*.advertise.name': 'The announced name; the name of the app if left out.',
  'endpoints.*.advertise.txt': 'Up to 8 extra values for the devices. No secrets.',
  ports: 'Fixed ports on every network of the machine, for a VPN server or a file server. Needs multiInstance: false. minHarbor 0.29.0.',
  'ports.*.service': 'The service that listens.',
  'ports.*.containerPort': 'The port inside the container.',
  'ports.*.hostPort': 'The port on the machine.',
  'ports.*.protocol': 'udp; or tcp, for a server that is not a web page (minHarbor 0.60.0).',
  'ports.*.purpose': 'What the port is for; the person who installs the app reads it.',
  permissions: 'Special rights per service. The person who installs the app must accept them.',
  hardening: 'What Harbor locks down in the container of a service. minHarbor 0.58.0.',
  'hardening.*.noNewPrivileges': 'false: the image needs sudo, su or another setuid program. true: it does not. If left out: on when minHarbor is 0.58.0 or newer.',
  'hardening.*.processLimit': 'How many processes and threads the service may have at once; 8192 if left out.',
  network: 'How the app reaches the internet. minHarbor 0.36.0.',
  'network.internet': 'What the app starts with: direct, vpn or offline. The operator can change it.',
  'network.requireVpn': 'true: the app may use the internet only through the VPN. minHarbor 0.48.0.',
  access: 'Who can get into the app. minHarbor 0.58.0.',
  'access.ownLogin': 'What a stranger sees at the address of the app. account: always a login page. first-visitor: a page to create the first account. optional: the app itself, its login is off at first. none: the app itself, it has no login.',
  'access.keepPrivate': 'true: Harbor never gives the app an address on the internet.',
  provides: 'What this app offers to Harbor itself.',
  'provides.ipLookup': 'The app answers questions about internet addresses. minHarbor 0.48.0.',
  'provides.ipLookup.path': 'The path Harbor calls, with ?ip=<address>.',
  'provides.backupPlace': 'The app stores the backups of Harbor. minHarbor 0.54.0.',
  'provides.backupPlace.path': 'The path of the backup storage on that endpoint.',
  'provides.backupPlace.username': 'The user name Harbor signs in with.',
  'provides.backupPlace.passwordSecret': 'The id of the generated secret Harbor signs in with.',
  'provides.backupPlace.delivery': 'relay: the app sends the backups on to another place. direct: they stay in the app.',
  health: 'How Harbor knows that the app is ready.',
  'health.path': 'A page that answers before anyone has an account.',
  'health.expectedStatus': 'The HTTP status codes that mean "ready".',
  'health.timeoutSeconds': 'How long one try may take.',
  'health.deadlineSeconds': 'How long the app may take to be ready. The first start is often the slowest.',
  ui: 'What the Open button opens.',
  'ui.primaryEndpoint': 'The endpoint the Open button opens.',
  storage: 'One entry for every volume of compose.yaml: what the app keeps.',
  'storage[].id': 'A name for this entry.',
  'storage[].composeVolume': 'The name of the volume in compose.yaml.',
  'storage[].purpose': 'What is in it, in words people understand.',
  'storage[].retention': 'Always retain: removing the app keeps the data.',
  'storage[].external': 'People may choose a folder of their own for it.',
  'storage[].external.hint': 'What to choose, for example a folder with a lot of room.',
  'storage[].external.required': 'true: the app cannot be installed without a folder.',
  'storage[].external.readOnly': 'true: the app can only read the folder.',
  secrets: 'Passwords and keys. Harbor generates them, or asks for them at the install.',
  'secrets[].id': 'A name for this secret.',
  'secrets[].source': 'generated (the default): Harbor makes the value. operator: the person who installs the app types it.',
  'secrets[].bytes': 'Always 32. For a generated secret.',
  'secrets[].encoding': 'Always hex. For a generated secret.',
  'secrets[].prompt': 'What to type and where to find it. For source: operator.',
  'secrets[].optional': 'true: it may stay empty. For source: operator.',
  'secrets[].minLength': 'The shortest value allowed. For source: operator.',
  'secrets[].maxLength': 'The longest value allowed. For source: operator.',
  'secrets[].retention': 'Always retain: removing the app keeps the secret.',
  'secrets[].showOnce': 'Show the generated value once after the install, under this label.',
  'secrets[].revealable': 'true: the app page can show it again after the password of Harbor. Needs showOnce. minHarbor 0.43.0.',
  'secrets[].bindings': 'The variables that get the value. Do not set them in compose.yaml too.',
  links: 'Private connections to other installed apps.',
  'links[].id': 'A name for this link. The other app answers at <id>-link.',
  'links[].purpose': 'What the other app is needed for.',
  'links[].optional': 'true: the app also works without it.',
  'links[].provider': 'Which apps fit. Any app if left out.',
  'links[].provider.packages': 'The ids of the apps that fit.',
  'links[].provider.endpoint': 'The endpoint of the other app; its main one if left out.',
  'links[].bindings': 'The variables that get the address of the other app.',
  'links[].bindings[].format': 'url (http://docs-link:3010), authority (docs-link:3010), host or port.',
  settings: 'Values people can change later. Not for passwords: they are shown. minHarbor 0.34.0.',
  'settings[].id': 'A name for this setting.',
  'settings[].label': 'What people read beside the field.',
  'settings[].help': 'What the setting does.',
  'settings[].type': 'The kind of value.',
  'settings[].default': 'The value until someone changes it.',
  'settings[].min': 'The smallest number allowed.',
  'settings[].max': 'The largest number allowed.',
  'settings[].maxLength': 'The longest text allowed. For type: string.',
  'settings[].choices': 'The values to choose from. For type: choice.',
  'settings[].choices[].value': 'What the app gets.',
  'settings[].choices[].label': 'What people read.',
  'settings[].onValue': 'What the app gets for on ("true" if left out). For type: boolean.',
  'settings[].offValue': 'What the app gets for off ("false" if left out). For type: boolean.',
  'settings[].bindings': 'The variables that get the value. Do not set them in compose.yaml too.',
  configuration: 'Variables that get the address of the app, for apps that send out links to themselves.',
  'configuration[].format': 'Which part of the address: url, origin, authority, host or scheme.',
  setup: 'What to do when the app is opened for the first time.',
  'setup.instructions': 'One or two sentences, plain text.',
  presentation: 'How the App Store shows the app.',
  'presentation.tagline': 'A few words under the name.',
  'presentation.category': 'The group in the App Store.',
  'presentation.icon': 'The file name of a square icon in this folder: .svg or .png, at most 256 KiB.',
  'presentation.gallery': 'File names of up to 6 screenshots, at most 1 MiB each.',
  'presentation.developer': 'Who makes the app.',
  'presentation.website': 'The website of the app.',
  'presentation.source': 'Where the source code is. minHarbor 0.30.0.',
  'presentation.releaseNotes': 'What changed; shown before an update.',
  'presentation.sizeHint': 'How much room it needs, such as "About 300 MB, plus your files".',
  'presentation.keywords': 'More words people search for. One of them may name the type in the App Store: `type: photos` (Harbor 0.59.0 reads it, older ones ignore it). minHarbor 0.58.0.',
  'presentation.recommended': 'Only for the official App Store. minHarbor 0.58.0.',
  'presentation.hideFromHome': 'true: no tile on the home screen, for helpers without a page.',
  'presentation.widget': 'A small box with live values on the home screen.',
  'presentation.widget.path': 'The path that answers with the JSON of the widget.',
  'presentation.widget.kind': 'metrics (numbers) or list.',
  'presentation.widget.refreshSeconds': 'How often Harbor asks again.',
};
const COMPOSE: Record<string, string> = {
  services: 'The containers of the app. They reach each other by these names.',
  'services.*.image': 'The image, such as ghcr.io/you/app:1.0. Harbor pins a tag by digest when it takes the package. It must exist for linux/amd64 and be public.',
  'services.*.build': 'Build the image from source instead. Only in a git repository, not in a zip.',
  'services.*.build.context': 'The folder to build, seen from the harbor/ folder, such as ../app.',
  'services.*.build.dockerfile': 'The name of the Dockerfile; Dockerfile if left out.',
  'services.*.command': 'What to run instead of the default command of the image, as a list: [my-server, --port, "80"].',
  'services.*.environment': 'Environment variables as NAME: value. Put numbers in quotes. No $ variables, no passwords (see secrets in manifest.yaml).',
  'services.*.depends_on': 'The services that must start first.',
  'services.*.depends_on.*.condition': 'service_started, or service_healthy to wait for its healthcheck.',
  'services.*.healthcheck': 'How Docker checks this service. Not needed for the main page: that is health in manifest.yaml.',
  'services.*.healthcheck.disable': "true: switch off the image's own check. Stands alone. minHarbor 0.28.4.",
  'services.*.healthcheck.test': 'The command, as a list that starts with CMD. With a shell: [CMD, sh, -c, "…"]. CMD-SHELL is not accepted.',
  'services.*.healthcheck.interval': 'Time between two checks, such as 10s.',
  'services.*.healthcheck.timeout': 'How long one check may take, such as 5s.',
  'services.*.healthcheck.retries': 'How many failed checks in a row mean "not healthy".',
  'services.*.healthcheck.start_period': 'How long failed checks do not count after the start.',
  'services.*.volumes': 'The folders this service keeps.',
  'services.*.volumes[].type': 'Always volume. A folder of the machine is chosen by people (storage.external in manifest.yaml).',
  'services.*.volumes[].source': 'The name of the volume, listed under volumes below.',
  'services.*.volumes[].target': 'The folder inside the container.',
  'services.*.volumes[].read_only': 'true: the service can only read it.',
  'services.*.cpu_shares': 'Lower than 1024 gives way to other apps when the machine is busy. minHarbor 0.47.0.',
  'services.*.cpus': 'The most processor cores it may use. minHarbor 0.47.0.',
  'services.*.mem_limit': 'The most memory it may use, such as 512m or 2g. minHarbor 0.47.0.',
  volumes: 'Every volume used above, as name: {}. Each one needs an entry under storage in manifest.yaml.',
};
const RELEASE: Record<string, string> = {
  schemaVersion: 'The version of this file format.',
  package: 'The package this file belongs to.',
  'package.id': 'The id in manifest.yaml.',
  'package.revision': 'The revision in manifest.yaml.',
  files: 'The checksums of the package files.',
  'files.manifest.yaml': 'manifest.yaml',
  'files.compose.yaml': 'compose.yaml',
  'files.README.md': 'README.md',
  assets: 'The checksums of the icon and the screenshots.',
  builds: 'The services built from source, and the commit they come from.',
  'builds.*.context': 'The folder that was built.',
  'builds.*.dockerfile': 'The Dockerfile that was used.',
  'builds.*.commit': 'The git commit.',
  'builds.*.tag': 'The name of the image on the machine.',
  images: 'The image of each service.',
  'images.*.reference': 'repository@sha256:…, the same as in compose.yaml.',
  'images.*.repository': 'The repository of the image.',
  'images.*.tag': 'The tag the digest was looked up for.',
  'images.*.platform': 'Always linux/amd64.',
  'images.*.platformDigest': 'The digest of the linux/amd64 image.',
  'images.*.appVersion': 'The version of the app in this image.',
  'images.*.imageCreated': 'When the image was made.',
  'images.*.source': 'Where the image is published.',
  qualification: 'The result of the install test. Written by the test, never by hand.',
  'qualification.status': 'passed, blocked or pending (not tested).',
  'qualification.date': 'When it was tested.',
  'qualification.node': 'The Node.js version of the test.',
  'qualification.dockerEngine': 'The Docker version of the test.',
  'qualification.dockerCompose': 'The Docker Compose version of the test.',
  'qualification.hostOs': 'The system of the test machine.',
  'qualification.appVersions': 'The app versions the test saw.',
  'qualification.notes': 'What the test did.',
};
const ANYWHERE: Record<string, string> = {
  service: 'The service of compose.yaml.',
  environment: 'The environment variable that gets the value.',
  endpoint: 'One of the endpoints above.',
  template: 'Text around the value, with {{value}} in it once, such as "postgres://app:{{value}}@db:5432/app".',
  encode: 'url: write the value so that it fits in an address.',
  sha256: 'The SHA-256 checksum.',
};

function published(schema: object, title: string, words: Record<string, string>): Schema {
  const unused = new Set(Object.keys(words));
  const describe = (at: string): string => {
    unused.delete(at);
    const text = words[at] ?? ANYWHERE[at.split('.').at(-1)!];
    if (!text) throw new Error(`${title}: say what ${at} is in scripts/package-schemas.ts`);
    return text;
  };
  const walk = (s: Schema, at: string): Schema => {
    const out: Schema = { ...s };
    if (out['pattern'] === IMAGE_REF_PATTERN && schema === COMPOSE_SOURCE_SCHEMA) out['pattern'] = AUTHOR_IMAGE_PATTERN;
    const said = typeof s['pattern'] === 'string' ? patternWords(s['pattern']) : null;
    if (said) out['patternErrorMessage'] = `Must be ${said}.`; // read by VS Code; other programs ignore it
    if (s['properties']) {
      out['properties'] = Object.fromEntries(Object.entries(s['properties'] as Record<string, Schema>).map(([k, v]) => {
        const field = at ? `${at}.${k}` : k;
        return [k, { description: describe(field), ...walk(v, field) }];
      }));
    }
    if (s['items']) out['items'] = walk(s['items'] as Schema, `${at}[]`);
    if (typeof s['additionalProperties'] === 'object') out['additionalProperties'] = walk(s['additionalProperties'] as Schema, `${at}.*`);
    return out;
  };
  const { $schema, $id: _, ...rest } = walk(schema as Schema, '');
  if (unused.size) throw new Error(`${title}: no such field any more: ${[...unused].join(', ')} (scripts/package-schemas.ts)`);
  return { $schema, title, $comment: 'Generated by pnpm openapi from src/contracts. Do not edit.', ...rest };
}

/** File name → text. The addresses are part of what `harbor packages init` writes (src/packages/scaffold.ts): do not rename. */
export function packageSchemaFiles(): Record<string, string> {
  const files = {
    'manifest.schema.json': published(MANIFEST_SCHEMA, 'Harbor app: manifest.yaml', MANIFEST),
    'compose.schema.json': published(COMPOSE_SOURCE_SCHEMA, 'Harbor app: compose.yaml', COMPOSE),
    'release.schema.json': published(RELEASE_SCHEMA, 'Harbor app: release.json (generated)', RELEASE),
  };
  return Object.fromEntries(Object.entries(files).map(([name, schema]) => [name, JSON.stringify(schema, null, 2) + '\n']));
}
