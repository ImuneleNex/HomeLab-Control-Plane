import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, type TestApp } from '../helpers/testApp.js';
import { DockerHostService } from '../../src/modules/docker/docker.service.js';
import { EventsService } from '../../src/modules/events/events.service.js';

/**
 * Regression: POST/PUT /api/docker/hosts returned the full `get()` record —
 * including the DECRYPTED tlsCa/tlsCert/tlsKey — while `list()` deliberately
 * hides TLS material (write-only design). A PUT with an empty body `{}`
 * leaked every stored secret of the host to the client.
 */

describe('docker host TLS secrets are write-only', () => {
  let t: TestApp;
  let hosts: DockerHostService;

  beforeAll(async () => {
    t = await createTestApp();
    hosts = new DockerHostService(t.db, new EventsService(t.db, t.app.bus));
  });

  afterAll(async () => {
    await t.close();
  });

  const SECRET = 'SUPER-SECRET-KEY-MATERIAL';

  it('create() does not return TLS secrets (but stores them)', async () => {
    const created = await hosts.create(
      { name: 'tls-host', host: '10.99.0.1', protocol: 'tls', tlsCa: 'CA-DATA', tlsCert: 'CERT-DATA', tlsKey: SECRET },
      null,
    );
    expect(created.id).toBeGreaterThan(0);
    expect(created).not.toHaveProperty('tlsKey');
    expect(created).not.toHaveProperty('tlsCa');
    expect(created).not.toHaveProperty('tlsCert');
    expect(JSON.stringify(created)).not.toContain(SECRET);

    // The secrets are still stored and usable internally.
    const full = await hosts.get(created.id);
    expect(full?.tlsKey).toBe(SECRET);
    expect(full?.tlsCa).toBe('CA-DATA');
  });

  it('update() does not return TLS secrets — even for an empty patch', async () => {
    const created = await hosts.create(
      { name: 'tls-host-2', host: '10.99.0.2', protocol: 'tls', tlsKey: SECRET },
      null,
    );

    // The exact shape that used to leak: PUT with an empty body.
    const updated = await hosts.update(created.id, {});
    expect(updated).toBeDefined();
    expect(JSON.stringify(updated)).not.toContain(SECRET);
    expect(updated).not.toHaveProperty('tlsKey');

    // A partial update that rotates only the description keeps the key working.
    const renamed = await hosts.update(created.id, { description: 'renamed' });
    expect(renamed?.description).toBe('renamed');
    expect(JSON.stringify(renamed)).not.toContain(SECRET);
    const full = await hosts.get(created.id);
    expect(full?.tlsKey).toBe(SECRET);
  });

  it('list() and getPublic() never expose TLS material', async () => {
    await hosts.create({ name: 'tls-host-3', host: '10.99.0.3', protocol: 'tls', tlsKey: SECRET }, null);
    const listed = JSON.stringify(await hosts.list());
    expect(listed).not.toContain(SECRET);
    const pub = JSON.stringify(await hosts.getPublic(1));
    expect(pub).not.toContain(SECRET);
  });
});
