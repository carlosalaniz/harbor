// So a device shows no warning (decision 109): the steps to trust Harbor's certificate, per kind of device,
// with the address of this machine in them. Pure.
export type DeviceId = 'ios' | 'android' | 'mac' | 'windows' | 'linux';

export const DEVICES: { id: DeviceId; label: string; steps: (url: string) => string[] }[] = [
  {
    id: 'ios',
    label: 'iPhone and iPad',
    steps: (url) => [
      'Open this page in Safari on the device and tap Download certificate. Then go to Settings → General → VPN & Device Management, tap the Harbor profile, and tap Install. Your passcode confirms it.',
      'Go to Settings → General → About → Certificate Trust Settings and turn on full trust for the one that starts with “Harbor Local CA”. Many people miss this step.',
      `Open ${url} in Safari. There is no warning now. Other browsers on the device use the same certificate.`,
    ],
  },
  {
    id: 'android',
    label: 'Android',
    steps: (url) => [
      'Open Settings → Security → More security settings → Install a certificate → CA certificate. The names differ by maker. Samsung: Biometrics and security → Other security settings.',
      'Pick the downloaded harbor-local-ca.crt, confirm the warning (Android shows it for every certificate you add), and name it Harbor.',
      `Open ${url} in Chrome. There is no warning now.`,
    ],
  },
  {
    id: 'mac',
    label: 'Mac',
    steps: (url) => [
      'Open the downloaded harbor-local-ca.crt. Keychain Access asks where to add it: choose the login keychain.',
      'In Keychain Access, find the one that starts with “Harbor Local CA”, open it, open Trust, and set “When using this certificate” to Always Trust. Close the window. Your password confirms it.',
      `Load ${url} again. The padlock is there, with no warning.`,
    ],
  },
  {
    id: 'windows',
    label: 'Windows',
    steps: (url) => [
      'Double-click harbor-local-ca.crt → Install Certificate → Local Machine (an administrator confirms) → “Place all certificates in the following store” → Trusted Root Certification Authorities → Finish.',
      `Close every browser window, then open ${url} again. The padlock is there.`,
    ],
  },
  {
    id: 'linux',
    label: 'Linux',
    steps: (url) => [
      'Copy harbor-local-ca.crt to /usr/local/share/ca-certificates/harbor-local-ca.crt with sudo, then run sudo update-ca-certificates.',
      'Close the browser completely and open it again. Chrome and Edge read the list of the system when they start. Firefox needs its own import, below.',
      `Open ${url}. The padlock is there.`,
    ],
  },
];

// The device this page is open on, from what the browser says about itself; null when it does not say.
// An iPad says it is a Mac, but no Mac has a touch screen.
export function deviceOf(userAgent: string, touchPoints: number): DeviceId | null {
  if (/iPhone|iPad|iPod/.test(userAgent)) return 'ios';
  if (/Android/.test(userAgent)) return 'android';
  if (/Macintosh/.test(userAgent)) return touchPoints > 1 ? 'ios' : 'mac';
  if (/Windows/.test(userAgent)) return 'windows';
  if (/Linux/.test(userAgent)) return 'linux';
  return null;
}
