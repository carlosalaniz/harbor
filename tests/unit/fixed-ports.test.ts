// Decision 369: fixed TCP ports. Harbor is not root, so the kernel's list of listeners answers for ports below 1024.
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { portReach } from '../../src/contracts/port-text.js';
import { listeningPorts, tcpPortFree } from '../../src/docker/ports.js';

const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:01BD 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 20001 1 0000000000000000 100 0 0 10 0
   1: 0100007F:4650 00000000:0000 0A 00000000:00000000 00:00000000 00000000   998        0 20002 1 0000000000000000 100 0 0 10 0
   2: 0100007F:C350 0100007F:008B 01 00000000:00000000 00:00000000 00000000   998        0 20003 1 0000000000000000 20 4 30 10 -1
`;
const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0016 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 20004 1 0000000000000000 100 0 0 10 0
`;

describe('fixed TCP ports (decision 369)', () => {
  it('reads the listeners, not the open connections', () => {
    expect([...listeningPorts(TCP)]).toEqual([445, 18000]);
    expect([...listeningPorts(TCP6)]).toEqual([22]);
    expect([...listeningPorts('')]).toEqual([]);
  });
  it('sees a port that something holds, and a free one', async () => {
    const srv = createServer();
    await new Promise<void>((r) => srv.listen(0, '0.0.0.0', () => r()));
    const port = (srv.address() as { port: number }).port;
    expect(await tcpPortFree(port)).toBe(false);
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await tcpPortFree(port)).toBe(true);
  });
  it('says who reaches it: a tunnel is for outside, a file server is not', () => {
    expect(portReach({ protocol: 'udp', hostPort: 51820 })).toContain('forward UDP 51820');
    expect(portReach({ protocol: 'tcp', hostPort: 445 })).toContain('Do not forward TCP 445');
  });
});
