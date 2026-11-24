import { describe, expect, it } from 'vitest';
import { createSnmpSession } from '../../src/discovery/links.js';
import { SnmpProbe } from '../../src/discovery/snmp.js';

const enabled = { enabled: true, community: 'public', timeoutMs: 500 };

describe('SNMP SSRF guard (P1.4)', () => {
  it('refuses to open a session to loopback', async () => {
    await expect(createSnmpSession('127.0.0.1', enabled)).resolves.toBeNull();
  });

  it('refuses to open a session to the metadata address', async () => {
    await expect(createSnmpSession('169.254.169.254', enabled)).resolves.toBeNull();
  });

  it('refuses to probe link-local / metadata hosts', async () => {
    const probe = new SnmpProbe(enabled);
    await expect(probe.probe('169.254.1.1')).resolves.toBeNull();
  });

  it('refuses to probe localhost', async () => {
    const probe = new SnmpProbe(enabled);
    await expect(probe.probe('localhost')).resolves.toBeNull();
  });

  it('still allows private homelab ranges (product feature)', async () => {
    const handle = await createSnmpSession('192.168.1.10', enabled);
    expect(handle).not.toBeNull();
    handle?.close();
  });
});
