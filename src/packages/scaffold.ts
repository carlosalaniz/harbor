// A small app that works, to start from (`harbor packages init`, issue #73). docs/DEVELOPER_PACKAGES.md §1 shows the
// same two files, and tests/unit/package-scaffold.test.ts keeps them equal and valid. Lines that start with "#" and no
// space after it are optional parts: they are valid too once the "#" is gone. Pure: the command writes the files.

const REPO = 'carlosalaniz/harbor';

/** Where an editor reads the schema of a package file: this repository, at the tag of a release. */
export const schemaAddress = (file: 'manifest' | 'compose', harborVersion: string): string => `https://raw.githubusercontent.com/${REPO}/v${harborVersion}/docs/schemas/${file}.schema.json`;
export const guideAddress = (harborVersion: string): string => `https://github.com/${REPO}/blob/v${harborVersion}/docs/DEVELOPER_PACKAGES.md`;

/** "My Notes_2" → id my-notes-2, name My Notes 2. */
export function scaffoldNames(folderName: string): { id: string; name: string } {
  const words = folderName.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) words.push('my', 'app');
  else if (!/^[a-z]/.test(words[0]!)) words.unshift('app');
  const id = words.join('-').slice(0, 63).replace(/-+$/, '');
  return { id, name: id.split('-').map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ') };
}

// A folder called "true" or "null" must stay text.
const text = (s: string): string => (/^(true|false|null)$/i.test(s) ? JSON.stringify(s) : s);

export interface ScaffoldOptions {
  id: string;
  name: string;
  harborVersion: string;
}

export function scaffoldFiles({ id, name, harborVersion }: ScaffoldOptions): Record<'manifest.yaml' | 'compose.yaml' | 'README.md' | 'icon.svg', string> {
  return {
    'manifest.yaml': `# yaml-language-server: $schema=${schemaAddress('manifest', harborVersion)}
# What your app is and how people open it.
apiVersion: harbor/v1alpha1
kind: Application
metadata:
  id: ${text(id)}
  name: ${text(name)}
  description: One sentence about what it does
release:
  revision: "1"              # raise it (2, 3, …) with every change: a higher one is an update
  #minHarbor: "0.58.0"       # the oldest Harbor it works on; "access" and "hardening" below need this one
deployment:
  compose: compose.yaml
  multiInstance: true        # false if a machine may have only one copy
  services:
    web: application         # every service of compose.yaml; a database is "infrastructure"
endpoints:
  web:
    service: web
    containerPort: 80        # the port your app listens on inside its container
    scheme: http
    exposure: direct
    browserContext: ordinary # "secure" if it works better over https (camera, clipboard)
health:                      # Harbor opens this page to see that the app is ready
  endpoint: web
  path: /                    # must answer before anyone has an account
  expectedStatus: [200]
  timeoutSeconds: 5
  deadlineSeconds: 90        # how long the first start may take
ui:
  primaryEndpoint: web       # what the Open button opens
presentation:
  tagline: A few words for the App Store
  category: other            # productivity media files automation network developer ai security finance home other
  icon: icon.svg             # square, .svg or .png, at most 256 KiB

# What does a stranger see at the address of your app? "account": a login page. "first-visitor": a page to create the
# first account. "none": the app itself. Until you say it, Harbor puts its own password in front of a new install.
#access:
#  ownLogin: none

# With minHarbor 0.58.0 or newer, no program in your app can get more rights than it started with (no-new-privileges).
# Does your image use sudo, su or another setuid program? Then switch that off for the service.
#hardening:
#  web:
#    noNewPrivileges: false

# Does your app keep files? Then use these lines and the volume lines in compose.yaml. What is not in a volume is
# lost at the next update.
#storage:
#  - id: data
#    composeVolume: data
#    purpose: What people put into the app
#    retention: retain
`,
    'compose.yaml': `# yaml-language-server: $schema=${schemaAddress('compose', harborVersion)}
# The containers of your app: a small part of Docker Compose. Harbor adds the ports, the network and the restarts.
services:
  web:
    image: nginx:1.28-alpine # your image: public, for linux/amd64. Harbor pins the tag by digest for you
    #environment:            # put numbers in quotes; passwords go under "secrets" in manifest.yaml
    #  TZ: UTC
    #volumes:
    #  - type: volume
    #    source: data
    #    target: /data       # the folder your app writes to
#volumes:
#  data: {}
`,
    'README.md': `# ${name}

What this app is for, in two or three sentences. People read this text in the App Store before they install.

## First use

How to log in, and what to do first.
`,
    'icon.svg': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#475569"/>
  <path d="M32 15l15 8.5v17L32 49l-15-8.5v-17z M17 23.5l15 8.5 15-8.5 M32 32v17" fill="none" stroke="#fff" stroke-width="3" stroke-linejoin="round"/>
</svg>
`,
  };
}

/** What to change first, one line each. */
export const SCAFFOLD_CHANGES: readonly string[] = [
  'compose.yaml: image (your app instead of nginx)',
  'manifest.yaml: containerPort and health.path (where your app answers), then the texts',
  'compose.yaml and manifest.yaml: the lines that start with #, if your app keeps files or has a login',
  'README.md and icon.svg: what people see in the App Store',
];
