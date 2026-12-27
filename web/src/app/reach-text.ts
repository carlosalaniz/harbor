// Who can reach an app, in the words of the install page. The install page and the review say the same thing (#60).
export interface Reach {
  home: boolean; // devices on the home network
  tailscale: boolean;
  internet: boolean; // one of the operator's domains
}

export function reachText(r: Reach): string {
  const base = r.home ? 'Your home network' : 'This machine';
  if (r.internet) return r.tailscale ? `${base}, Tailscale and the internet` : `${base} and the internet`;
  if (r.tailscale) return `${base} and Tailscale`;
  return r.home ? base : 'Only you, on this machine';
}
