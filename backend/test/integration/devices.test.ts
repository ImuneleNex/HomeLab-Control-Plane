import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('devices API', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  async function createDevice(payload: Record<string, unknown>) {
    return t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload,
    });
  }

  it('creates a manual device and resolves vendor from MAC OUI', async () => {
    const res = await createDevice({
      name: 'NAS',
      ip: '192.168.1.50',
      mac: 'DC:A6:32:11:22:33',
      deviceType: 'nas',
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { device: { id: number; vendor: string; deviceType: string } };
    expect(body.device.id).toBeGreaterThan(0);
    expect(body.device.vendor).toBe('Raspberry Pi');
    expect(body.device.deviceType).toBe('nas');
  });

  it('lists devices', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { devices: unknown[]; total: number };
    expect(body.devices.length).toBe(1);
    expect(body.total).toBe(1);
  });

  it('gets a device by id', async () => {
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const { devices } = JSON.parse(list.body) as { devices: Array<{ id: number }> };
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/devices/${devices[0]!.id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { device: { name: string } }).device.name).toBe('NAS');
  });

  it('updates a device', async () => {
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const { devices } = JSON.parse(list.body) as { devices: Array<{ id: number }> };
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/devices/${devices[0]!.id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { name: 'Main NAS', notes: 'synology ds920+' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { device: { name: string; notes: string } };
    expect(body.device.name).toBe('Main NAS');
    expect(body.device.notes).toBe('synology ds920+');
  });

  it('returns device status stats', async () => {
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices/stats',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { unknown: number; total: number };
    expect(body.total).toBe(1);
    expect(body.unknown).toBe(1);
  });

  it('returns history (empty for a fresh device)', async () => {
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const { devices } = JSON.parse(list.body) as { devices: Array<{ id: number }> };
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/devices/${devices[0]!.id}/history`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { history: unknown[] }).history).toEqual([]);
  });

  it('rejects invalid IP addresses', async () => {
    const res = await createDevice({ ip: '999.1.1.1' });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a duplicate device IP with 409 (P2.18)', async () => {
    const first = await createDevice({ name: 'Router', ip: '192.168.1.1' });
    expect(first.statusCode).toBe(201);
    // The UNIQUE(devices.ip) constraint from migration 006 turns a second
    // insert into a clean 409 instead of a second device row (the old bug).
    const dup = await createDevice({ name: 'Router clone', ip: '192.168.1.1' });
    expect(dup.statusCode).toBe(409);
    // Only one device exists with that IP.
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/devices?search=192.168.1.1',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const body = JSON.parse(list.body) as { total: number };
    expect(body.total).toBe(1);
  });

  it('returns the real total count across pages (P2.1)', async () => {
    // Create 15 devices with a distinctive name, then ask for a page of 5
    // filtered to that prefix — total must be 15 (the whole match set),
    // not the page size.
    for (let i = 0; i < 15; i++) {
      await createDevice({ name: `paged-${i}`, ip: `192.168.2.${100 + i}` });
    }
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices?search=paged-&limit=5&offset=0',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { devices: unknown[]; total: number };
    expect(body.devices.length).toBe(5);
    expect(body.total).toBe(15);
  });

  it('escapes LIKE wildcards in search (P1.8)', async () => {
    await createDevice({ name: 'disk 100%', ip: '192.168.1.60' });
    await createDevice({ name: 'disk 100x', ip: '192.168.1.61' });

    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices?search=100%25',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { devices: Array<{ name: string }> };
    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]!.name).toBe('disk 100%');
  });

  it('deletes a device', async () => {
    const list = await t.app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    const { devices } = JSON.parse(list.body) as { devices: Array<{ id: number }> };
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/devices/${devices[0]!.id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(res.statusCode).toBe(200);
    const gone = await t.app.inject({
      method: 'GET',
      url: `/api/devices/${devices[0]!.id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(gone.statusCode).toBe(404);
  });
});
