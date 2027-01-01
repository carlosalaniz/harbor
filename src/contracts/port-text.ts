import type { FixedPortDto } from './api.js';

// What a fixed port means for who can reach it, in one sentence for the plan, the console and the CLI. A UDP port is a
// VPN tunnel, which is made to be reached from outside; a TCP port (a file server, decision 369) mostly is not.
export const portReach = (p: Pick<FixedPortDto, 'protocol' | 'hostPort'>): string =>
  p.protocol === 'udp'
    ? `To reach it from outside, forward UDP ${p.hostPort} on your router to this machine`
    : `Your home network and Tailscale reach it. Do not forward TCP ${p.hostPort} on your router, unless the app says it is made for the internet`;
