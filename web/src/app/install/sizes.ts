// Free bytes of an install location, null when unknown.
export function freeBytes(cd: { totalBytes: number | null; usedBytes: number | null }): number | null {
  return cd.totalBytes !== null && cd.usedBytes !== null ? Math.max(0, cd.totalBytes - cd.usedBytes) : null;
}

// Decimal units on the install page (decision 157), so free space reads like the packages' size hints
// ("about 4 GB") and like the label on the drive itself.
export function fmtGB(n: number): string {
  const units: [number, string][] = [
    [1e12, 'TB'],
    [1e9, 'GB'],
    [1e6, 'MB'],
  ];
  for (const [u, name] of units) if (n >= u) return `${(n / u).toFixed(n / u >= 100 ? 0 : 1).replace(/\.0$/, '')} ${name}`;
  return `${Math.round(n / 1e3)} kB`;
}
// lsblk sizes ("14.4G") are binary units: show them in the same decimal units.
export function fmtDeviceSize(size: string): string {
  const m = /^([\d.]+)([KMGTP])$/i.exec(size.trim());
  if (!m) return size;
  return fmtGB(Number(m[1]) * 1024 ** ('KMGTP'.indexOf(m[2]!.toUpperCase()) + 1));
}
