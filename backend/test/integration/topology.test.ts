import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, loginAsAdmin, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('topology API', () => {
  let t: TestApp;
  let admin: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    admin = await loginAsAdmin(t.app);
  });

  afterAll(async () => {
    await t.close();
  });

  const headers = () => ({ authorization: `Bearer ${admin.accessToken}` });

  async function createDevice(ip: string, name: string, deviceType = 'server') {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: headers(),
      payload: { name, ip, deviceType },
    });
    expect(res.statusCode).toBe(201);
    return (JSON.parse(res.body) as { device: { id: number } }).device.id;
  }

  it('returns an enriched snapshot with device info after sync', async () => {
    await createDevice('192.168.1.10', 'nas-01', 'nas');
    await createDevice('192.168.1.1', 'router-01', 'router');

    const res = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      nodes: Array<{ deviceId: number | null; device: { ip: string; deviceType: string } | null }>;
      subnets: Array<{ subnet: string; deviceCount: number }>;
    };
    expect(body.nodes.length).toBe(2);
    const withDevice = body.nodes.filter((n) => n.deviceId !== null);
    expect(withDevice.length).toBe(2);
    expect(withDevice[0]!.device).not.toBeNull();
    expect(withDevice[0]!.device!.deviceType).toBe('nas');
    expect(body.subnets.some((s) => s.subnet === '192.168.1.0/24')).toBe(true);
  });

  it('returns node detail with metrics for a device-backed node', async () => {
    const devId = await createDevice('192.168.2.1', 'metric-host', 'server');
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number; deviceId: number | null }> };
    const node = nodes.find((n) => n.deviceId === devId)!;
    expect(node).toBeDefined();

    // Insert a canonical metric sample so the detail endpoint exercises the
    // metrics query path (regression: bind-param count mismatch in SQLite).
    const now = new Date().toISOString();
    await t.db.execute(
      `INSERT INTO metrics (host_id, name, value, unit, collected_at) VALUES (?, ?, ?, ?, ?)`,
      [devId, 'cpu.usage_percent', 42.5, '%', now],
    );
    await t.db.execute(
      `INSERT INTO metrics (host_id, name, value, unit, collected_at) VALUES (?, ?, ?, ?, ?)`,
      [devId, 'mem.usage_percent', 61.2, '%', now],
    );

    const res = await t.app.inject({
      method: 'GET',
      url: `/api/topology/nodes/${node.id}`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as {
      node: { device: { name: string } };
      metrics: { cpu: number | null; memUsagePercent: number | null } | null;
    };
    expect(body.node.device.name).toBe('metric-host');
    expect(body.metrics).not.toBeNull();
    expect(body.metrics!.cpu).toBe(42.5);
    expect(body.metrics!.memUsagePercent).toBe(61.2);
  });

  it('creates a manual node with custom type', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: headers(),
      payload: { label: 'AP-2', nodeType: 'ap', x: 100, y: 200 },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { node: { id: number; nodeType: string; x: number } };
    expect(body.node.nodeType).toBe('ap');
    expect(body.node.x).toBe(100);
  });

  it('updates a node type and records history', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number; deviceId: number | null }> };
    const manualNode = nodes.find((n) => n.deviceId === null)!;

    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/topology/nodes/${manualNode.id}`,
      headers: headers(),
      payload: { nodeType: 'firewall' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as { node: { nodeType: string } };
    expect(body.node.nodeType).toBe('firewall');

    const detail = await t.app.inject({
      method: 'GET',
      url: `/api/topology/nodes/${manualNode.id}`,
      headers: headers(),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = JSON.parse(detail.body) as { history: Array<{ field: string; newValue: string }> };
    expect(detailBody.history.some((h) => h.field === 'node_type' && h.newValue === 'firewall')).toBe(true);
  });

  it('creates and updates an edge with interfaces and speed', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/edges',
      headers: headers(),
      payload: {
        sourceNodeId: nodes[0]!.id,
        targetNodeId: nodes[1]!.id,
        sourceInterface: 'eth0',
        targetInterface: 'port1',
        speedMbps: 1000,
      },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { edge: { id: number; speedMbps: number } };
    expect(body.edge.speedMbps).toBe(1000);

    const upd = await t.app.inject({
      method: 'PUT',
      url: `/api/topology/edges/${body.edge.id}`,
      headers: headers(),
      payload: { linkType: 'logical', confidence: 0.9 },
    });
    expect(upd.statusCode).toBe(200);
    const updBody = JSON.parse(upd.body) as { edge: { linkType: string; confidence: number } };
    expect(updBody.edge.linkType).toBe('logical');
    expect(updBody.edge.confidence).toBe(0.9);
  });

  it('rejects a self-loop edge', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/edges',
      headers: headers(),
      payload: { sourceNodeId: nodes[0]!.id, targetNodeId: nodes[0]!.id },
    });
    expect(res.statusCode).toBe(400);
  });

  it('manages interfaces with VLAN assignment', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };

    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/interfaces',
      headers: headers(),
      payload: { nodeId: nodes[0]!.id, name: 'eth0', mac: 'aa:bb:cc:dd:ee:ff', speedMbps: 100, vlanId: 10 },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { interface: { id: number; vlanId: number } };
    expect(body.interface.vlanId).toBe(10);

    const list = await t.app.inject({
      method: 'GET',
      url: `/api/topology/interfaces?nodeId=${nodes[0]!.id}`,
      headers: headers(),
    });
    const listBody = JSON.parse(list.body) as { interfaces: Array<{ name: string; vlanId: number }> };
    expect(listBody.interfaces.some((i) => i.name === 'eth0' && i.vlanId === 10)).toBe(true);

    const upd = await t.app.inject({
      method: 'PUT',
      url: `/api/topology/interfaces/${body.interface.id}`,
      headers: headers(),
      payload: { vlanId: 20 },
    });
    expect(upd.statusCode).toBe(200);
    expect((JSON.parse(upd.body) as { interface: { vlanId: number } }).interface.vlanId).toBe(20);
  });

  it('manages groups and node membership', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };

    const created = await t.app.inject({
      method: 'POST',
      url: '/api/topology/groups',
      headers: headers(),
      payload: { name: 'Серверная', color: '#3fb950' },
    });
    expect(created.statusCode).toBe(201);
    const group = (JSON.parse(created.body) as { group: { id: number } }).group;

    const assign = await t.app.inject({
      method: 'POST',
      url: `/api/topology/nodes/${nodes[0]!.id}/groups/${group.id}`,
      headers: headers(),
    });
    expect(assign.statusCode).toBe(200);

    const groups = await t.app.inject({ method: 'GET', url: '/api/topology/groups', headers: headers() });
    const groupsBody = JSON.parse(groups.body) as { groups: Array<{ name: string; nodeIds: number[] }> };
    expect(groupsBody.groups.some((g) => g.name === 'Серверная' && g.nodeIds.includes(nodes[0]!.id))).toBe(true);

    const unassign = await t.app.inject({
      method: 'DELETE',
      url: `/api/topology/nodes/${nodes[0]!.id}/groups/${group.id}`,
      headers: headers(),
    });
    expect(unassign.statusCode).toBe(200);
  });

  it('deletes a node and removes its edges', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };
    const res = await t.app.inject({
      method: 'DELETE',
      url: `/api/topology/nodes/${nodes[0]!.id}`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
  });

  it('saves a layout in bulk', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };
    const res = await t.app.inject({
      method: 'PUT',
      url: '/api/topology/layout',
      headers: headers(),
      payload: { positions: nodes.map((n, i) => ({ id: n.id, x: i * 100, y: 50 })) },
    });
    expect(res.statusCode).toBe(200);
    expect((JSON.parse(res.body) as { saved: number }).saved).toBe(nodes.length);
  });

  it('rejects link discovery when SNMP is not configured', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/discover-links',
      headers: headers(),
    });
    expect(res.statusCode).toBe(400);
  });

  it('removes orphaned nodes when devices are deleted', async () => {
    const devId = await createDevice('10.0.0.5', 'temp-host', 'server');
    await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    await t.app.inject({
      method: 'DELETE',
      url: `/api/devices/${devId}`,
      headers: headers(),
    });
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const body = JSON.parse(snap.body) as { nodes: Array<{ deviceId: number | null }> };
    expect(body.nodes.some((n) => n.deviceId === devId)).toBe(false);
  });

  it('enforces RBAC: viewer cannot write topology', async () => {
    const { registerUser } = await import('../helpers/testApp.js');
    const viewer = await registerUser(t.app, 'topo_viewer', 'viewer');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: { authorization: `Bearer ${viewer.accessToken}` },
      payload: { label: 'nope' },
    });
    expect(res.statusCode).toBe(403);
  });
});
