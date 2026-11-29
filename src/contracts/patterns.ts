export const ID_PATTERN = '^[a-z][a-z0-9-]{0,62}$';
export const ENV_KEY_PATTERN = '^[A-Za-z_][A-Za-z0-9_]*$'; // POSIX names; mixed case is common (JELLYFIN_PublishedServerUrl, FORGEJO__server__ROOT_URL)
export const REVISION_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const DIGEST_PATTERN = '^sha256:[a-f0-9]{64}$';
// repository@sha256:<64 hex>; repositories are lowercase with optional registry host and path.
export const IMAGE_REF_PATTERN = '^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?(/[a-z0-9]+([._-][a-z0-9]+)*)*@sha256:[a-f0-9]{64}$';
export const RELATIVE_PATH_PATTERN = '^/[A-Za-z0-9._~/-]*$';
export const ABSOLUTE_CONTAINER_PATH_PATTERN = '^/[^\\0]*[^/\\0]$';
export const DURATION_PATTERN = '^[0-9]{1,6}(ms|s|m|h)$';
export const UUID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
export const SHA256_HEX_PATTERN = '^[a-f0-9]{64}$';
// a Harbor release version ("0.28.2"): catalog index `minHarbor` (decision 158). Leading zeros pass; left as is
// because the format only grows (decision 159).
export const HARBOR_VERSION_PATTERN = '^\\d{1,4}\\.\\d{1,4}\\.\\d{1,6}$';
// the manifest's `release.minHarbor` (decision 161), new in 0.28.2: canonical only (no leading zeros), so a
// declared value is spelled exactly like the release tag the harbor-apps CI looks up (v<x.y.z>)
export const MANIFEST_MIN_HARBOR_PATTERN = '^(0|[1-9]\\d{0,3})\\.(0|[1-9]\\d{0,3})\\.(0|[1-9]\\d{0,5})$';

// decision 200: a DNS-SD service type an endpoint is announced under (RFC 6335 service name of 1-15 characters:
// lowercase letters, digits and inner single hyphens, at least one letter), TCP only
export const ADVERTISE_TYPE_PATTERN = '^_(?![a-z0-9-]*--)(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,13}[a-z0-9])?\\._tcp$';
// decision 200: a TXT key (RFC 6763 recommends 9 characters or fewer)
export const ADVERTISE_TXT_KEY_PATTERN = '^[a-z0-9-]{1,9}$';

export const ID_RE = new RegExp(ID_PATTERN);
export const ENV_KEY_RE = new RegExp(ENV_KEY_PATTERN);
export const IMAGE_REF_RE = new RegExp(IMAGE_REF_PATTERN);
export const UUID_RE = new RegExp(UUID_PATTERN);

// Any `$` that begins a Compose interpolation expression (`${VAR}`, `$VAR`, `$$`).
export const INTERPOLATION_RE = /\$(?=[{A-Za-z_$])/;

export function parseDuration(value: string): number | null {
  const m = /^([0-9]{1,6})(ms|s|m|h)$/.exec(value);
  if (!m) return null;
  const n = Number(m[1]);
  switch (m[2]) {
    case 'ms': return n;
    case 's': return n * 1000;
    case 'm': return n * 60_000;
    case 'h': return n * 3_600_000;
    case undefined:
    default: return null;
  }
}

// Decision 139: where a secret goes inside an environment literal (secrets[].bindings[].template).
export const SECRET_TEMPLATE_SLOT = '{{value}}';
