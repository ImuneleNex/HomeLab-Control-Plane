import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';
import { CACHE_KEYS } from '../../src/cache/responseCache.js';

/**
 * P3.4: /api/topology and /api/monitoring/overview are served from a TTL
 * cache that every mutation invalidates. A regression that forgets an
 * invalidation (e.g. the handlers that emit no event) would serve stale
 * snapshots — these tests pin the invalidation contract.
 */
describe('response cache invalidation (P3.4)', () => {
  let t: TestApp;
  let admin: TestUser;
  const headers = () => ({ authorization: `Bearer ${admin.accessToken}` });
  const topologyCache = () => (t.app as any).ctx.cache.get(CACHE_KEYS.topology);
  const overviewCache = () => (t.app as any).ctx.cache.get(CACHE_KEYS.monitoringOverview);

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  async function createDevice(ip: string, name: string) {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: headers(),
      payload: { name, ip, deviceType: 'server' },
    });
    expect(res.statusCode).toBe(201);
  }

  it('serves /api/topology from cache and invalidates it on a node mutation', async () => {
    const first = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(first.statusCode).toBe(200);
    expect(topologyCache()).toBeDefined();

    const create = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: headers(),
      payload: { label: 'cached-node' },
    });
    expect(create.statusCode).toBe(201);
    expect(topologyCache()).toBeUndefined();

    const second = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(second.statusCode).toBe(200);
    const body = JSON.parse(second.body) as { nodes: Array<{ label: string }> };
    expect(body.nodes.some((n) => n.label === 'cached-node')).toBe(true);
    expect(topologyCache()).toBeDefined();
  });

  it('serves the cached snapshot without recomputing (cache hit)', async () => {
    const first = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(first.statusCode).toBe(200);
    expect(topologyCache()).toBeDefined();

    // Write straight to the DB, bypassing every route and the event bus — no
    // invalidation source fires, so the next GET must be a cache hit.
    const now = new Date().toISOString();
    await t.db.execute(
      `INSERT INTO topology_nodes (device_id, label, node_type, x, y, color, created_at, updated_at)
       VALUES (NULL, 'direct-db-node', 'device', 0, 0, '', ?, ?)`,
      [now, now],
    );
    expect(topologyCache()).toBeDefined();

    const second = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(second.statusCode).toBe(200);
    // A miss would re-run getSnapshot and include the direct insert — an
    // identical payload proves the cached snapshot was served as-is.
    expect(second.body).toBe(first.body);
    const body = JSON.parse(second.body) as { nodes: Array<{ label: string }> };
    expect(body.nodes.some((n) => n.label === 'direct-db-node')).toBe(false);
  });

  it('invalidates the topology cache when a device changes (snapshot embeds devices)', async () => {
    const warm = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(warm.statusCode).toBe(200);
    expect(topologyCache()).toBeDefined();

    await createDevice('192.168.70.1', 'seed-device');
    expect(topologyCache()).toBeUndefined();

    // P3.2: reconcile the new device into a node explicitly — GET is read-only.
    const sync = await t.app.inject({ method: 'POST', url: '/api/topology/sync', headers: headers() });
    expect(sync.statusCode).toBe(200);

    const fresh = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const body = JSON.parse(fresh.body) as { nodes: Array<{ device: { ip: string } | null }> };
    expect(body.nodes.some((n) => n.device?.ip === '192.168.70.1')).toBe(true);
    expect(topologyCache()).toBeDefined();

    // Deleting the device must invalidate too — the node stays (P2.8) but its
    // device info must refresh.
    const rows = await t.db.query<{ id: number }>("SELECT id FROM devices WHERE ip = '192.168.70.1'");
    const devId = Number(rows[0]?.id);
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/devices/${devId}`,
      headers: headers(),
    });
    expect(del.statusCode).toBe(200);
    expect(topologyCache()).toBeUndefined();
  });

  it('invalidates the topology cache on layout save', async () => {
    const warm = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(warm.statusCode).toBe(200);
    const body = JSON.parse(warm.body) as { nodes: Array<{ id: number }> };
    const node = body.nodes[0]!;
    expect(topologyCache()).toBeDefined();

    const res = await t.app.inject({
      method: 'PUT',
      url: '/api/topology/layout',
      headers: headers(),
      payload: { positions: [{ id: node.id, x: 5, y: 6 }] },
    });
    expect(res.statusCode).toBe(200);
    expect(topologyCache()).toBeUndefined();
  });

  it('invalidates the topology cache on an edge update (a handler that emits no event)', async () => {
    const a = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: headers(),
      payload: { label: 'edge-a' },
    });
    const b = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: headers(),
      payload: { label: 'edge-b' },
    });
    const nodeA = (JSON.parse(a.body) as { node: { id: number } }).node.id;
    const nodeB = (JSON.parse(b.body) as { node: { id: number } }).node.id;

    const edge = await t.app.inject({
      method: 'POST',
      url: '/api/topology/edges',
      headers: headers(),
      payload: { sourceNodeId: nodeA, targetNodeId: nodeB },
    });
    expect(edge.statusCode).toBe(201);
    const edgeId = (JSON.parse(edge.body) as { edge: { id: number } }).edge.id;

    const warm = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(warm.statusCode).toBe(200);
    expect(topologyCache()).toBeDefined();

    const upd = await t.app.inject({
      method: 'PUT',
      url: `/api/topology/edges/${edgeId}`,
      headers: headers(),
      payload: { label: 'uplink' },
    });
    expect(upd.statusCode).toBe(200);
    expect(topologyCache()).toBeUndefined();
  });

  it('invalidates the topology cache on import', async () => {
    const warm = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(warm.statusCode).toBe(200);
    expect(topologyCache()).toBeDefined();

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/import',
      headers: headers(),
      payload: { nodes: [{ id: 900, label: 'imported-1' }], edges: [], groups: [] },
    });
    expect(res.statusCode).toBe(201);
    expect(topologyCache()).toBeUndefined();
  });

  it('caches the overview and invalidates it on host create / update / delete', async () => {
    const first = await t.app.inject({ method: 'GET', url: '/api/monitoring/overview', headers: headers() });
    expect(first.statusCode).toBe(200);
    expect(overviewCache()).toBeDefined();

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/monitoring/hosts',
      headers: headers(),
      payload: { name: 'cache-host', address: '10.9.9.9' },
    });
    expect(created.statusCode).toBe(201);
    expect(overviewCache()).toBeUndefined();

    const withHost = await t.app.inject({ method: 'GET', url: '/api/monitoring/overview', headers: headers() });
    const withHostBody = JSON.parse(withHost.body) as {
      hosts: Array<{ host: { name: string } }>;
    };
    expect(withHostBody.hosts.some((h) => h.host.name === 'cache-host')).toBe(true);
    expect(overviewCache()).toBeDefined();

    const hostId = (JSON.parse(created.body) as { host: { id: number } }).host.id;
    const updated = await t.app.inject({
      method: 'PUT',
      url: `/api/monitoring/hosts/${hostId}`,
      headers: headers(),
      payload: { name: 'cache-host-renamed' },
    });
    expect(updated.statusCode).toBe(200);
    expect(overviewCache()).toBeUndefined();

    const renamed = await t.app.inject({ method: 'GET', url: '/api/monitoring/overview', headers: headers() });
    const renamedBody = JSON.parse(renamed.body) as { hosts: Array<{ host: { name: string } }> };
    expect(renamedBody.hosts.some((h) => h.host.name === 'cache-host-renamed')).toBe(true);

    const removed = await t.app.inject({
      method: 'DELETE',
      url: `/api/monitoring/hosts/${hostId}`,
      headers: headers(),
    });
    expect(removed.statusCode).toBe(200);
    expect(overviewCache()).toBeUndefined();

    const gone = await t.app.inject({ method: 'GET', url: '/api/monitoring/overview', headers: headers() });
    const goneBody = JSON.parse(gone.body) as { hosts: Array<{ host: { name: string } }> };
    expect(goneBody.hosts.some((h) => h.host.name === 'cache-host-renamed')).toBe(false);
  });

  it('invalidates the overview cache on a manual collect', async () => {
    const warm = await t.app.inject({ method: 'GET', url: '/api/monitoring/overview', headers: headers() });
    expect(warm.statusCode).toBe(200);
    expect(overviewCache()).toBeDefined();

    const collect = await t.app.inject({ method: 'POST', url: '/api/monitoring/collect', headers: headers() });
    expect(collect.statusCode).toBe(200);
    expect(overviewCache()).toBeUndefined();
  });
});
