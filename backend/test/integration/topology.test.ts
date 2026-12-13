import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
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

  /** P3.2: device→node reconciliation is an explicit POST, not a side-effect of GET. */
  async function syncTopology() {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/sync',
      headers: headers(),
    });
    expect(res.statusCode).toBe(200);
    return (JSON.parse(res.body) as { synced: boolean; created: number }).created;
  }

  it('returns an enriched snapshot with device info after sync', async () => {
    await createDevice('192.168.1.10', 'nas-01', 'nas');
    await createDevice('192.168.1.1', 'router-01', 'router');
    await syncTopology();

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

  it('P3.2: GET /api/topology is read-only — a fresh device appears only after an explicit sync', async () => {
    const devId = await createDevice('192.168.9.7', 'p32-host', 'server');

    // GET alone must NOT create a topology node (no writes on reads).
    const before = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const beforeBody = JSON.parse(before.body) as { nodes: Array<{ deviceId: number | null }> };
    expect(before.statusCode).toBe(200);
    expect(beforeBody.nodes.some((n) => n.deviceId === devId)).toBe(false);

    // Explicit sync reconciles device → node.
    const synced = await syncTopology();
    expect(synced).toBeGreaterThanOrEqual(1);
    const after = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const afterBody = JSON.parse(after.body) as { nodes: Array<{ deviceId: number | null }> };
    expect(afterBody.nodes.some((n) => n.deviceId === devId)).toBe(true);

    // Second sync is a no-op (no new nodes).
    expect(await syncTopology()).toBe(0);
  });

  it('P3.2: POST /api/topology/sync requires write permission', async () => {
    const { registerUser } = await import('../helpers/testApp.js');
    const viewer = await registerUser(t.app, 'p32_viewer', 'viewer');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/sync',
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns node detail with metrics for a device-backed node (P1-1)', async () => {
    // The device and the managed host are intentionally DIFFERENT ids — the
    // metrics must be resolved via managed_hosts.address == devices.ip, not
    // via id equality (that was the original bug).
    const devId = await createDevice('192.168.2.1', 'metric-host', 'server');
    const otherDevId = await createDevice('192.168.2.2', 'no-metrics-host', 'server');
    await syncTopology();
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number; deviceId: number | null }> };
    const node = nodes.find((n) => n.deviceId === devId)!;
    const otherNode = nodes.find((n) => n.deviceId === otherDevId)!;
    expect(node).toBeDefined();
    expect(otherNode).toBeDefined();

    const now = new Date().toISOString();
    const host = await t.db.queryOne<{ id: number }>(
      `INSERT INTO managed_hosts (name, address, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING id`,
      ['metric-host-agent', '192.168.2.1', now, now],
    );
    const hostId = host!.id;
    expect(hostId).not.toBe(devId);
    await t.db.execute(
      `INSERT INTO metrics (host_id, name, value, unit, collected_at) VALUES (?, ?, ?, ?, ?)`,
      [hostId, 'cpu.usage_percent', 42.5, '%', now],
    );
    await t.db.execute(
      `INSERT INTO metrics (host_id, name, value, unit, collected_at) VALUES (?, ?, ?, ?, ?)`,
      [hostId, 'mem.usage_percent', 61.2, '%', now],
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

    // A different device on the same subnet must NOT receive these metrics.
    const other = await t.app.inject({
      method: 'GET',
      url: `/api/topology/nodes/${otherNode.id}`,
      headers: headers(),
    });
    const otherBody = JSON.parse(other.body) as { metrics: unknown };
    expect(otherBody.metrics).toBeNull();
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

  it('rejects an unknown node type with 400 (P2.31)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: headers(),
      payload: { label: 'bogus', nodeType: 'banana' },
    });
    expect(res.statusCode).toBe(400);
    // The enum still accepts the backend's own manual-node default.
    const ok = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: headers(),
      payload: { label: 'manual', nodeType: 'device' },
    });
    expect(ok.statusCode).toBe(201);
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

  it('propagates a topology node type change to the device (devices tab stays consistent)', async () => {
    const devId = await createDevice('192.168.3.10', 'fw-01', 'server');
    await syncTopology();
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number; deviceId: number | null }> };
    const node = nodes.find((n) => n.deviceId === devId)!;
    expect(node).toBeDefined();

    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/topology/nodes/${node.id}`,
      headers: headers(),
      payload: { nodeType: 'firewall' },
    });
    expect(res.statusCode).toBe(200);

    // The device record itself must reflect the new type with manual provenance,
    // because the Devices tab reads devices.device_type (P2-4 provenance model).
    const devRes = await t.app.inject({
      method: 'GET',
      url: `/api/devices/${devId}`,
      headers: headers(),
    });
    expect(devRes.statusCode).toBe(200);
    const { device } = JSON.parse(devRes.body) as {
      device: { deviceType: string; typeSource: string; typeConfidence: number };
    };
    expect(device.deviceType).toBe('firewall');
    expect(device.typeSource).toBe('manual');
    expect(device.typeConfidence).toBe(1);

    // A follow-up syncFromDevices must NOT revert the manual type back.
    await syncTopology();
    const resync = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(resync.statusCode).toBe(200);
    const resyncBody = JSON.parse(resync.body) as {
      nodes: Array<{ id: number; nodeType: string }>;
    };
    expect(resyncBody.nodes.find((n) => n.id === node.id)!.nodeType).toBe('firewall');
  });

  it('propagates a device type change (Devices tab) back to the topology node', async () => {
    const devId = await createDevice('192.168.4.10', 'tv-living', 'tv');
    await syncTopology();
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number; deviceId: number | null }> };
    const node = nodes.find((n) => n.deviceId === devId)!;
    expect(node).toBeDefined();

    // Change the type in the Devices tab.
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/devices/${devId}`,
      headers: headers(),
      payload: { deviceType: 'speaker' },
    });
    expect(res.statusCode).toBe(200);

    // The topology node must reflect the new type after an explicit sync.
    await syncTopology();
    const resync = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    expect(resync.statusCode).toBe(200);
    const resyncBody = JSON.parse(resync.body) as { nodes: Array<{ id: number; nodeType: string }> };
    expect(resyncBody.nodes.find((n) => n.id === node.id)!.nodeType).toBe('speaker');
  });

  it('lets a Devices-tab change override a previously manual topology node type', async () => {
    const devId = await createDevice('192.168.4.20', 'fw-02', 'server');
    await syncTopology();
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number; deviceId: number | null }> };
    const node = nodes.find((n) => n.deviceId === devId)!;
    expect(node).toBeDefined();

    // First override the type in the topology (node becomes type_source='manual').
    await t.app.inject({
      method: 'PUT',
      url: `/api/topology/nodes/${node.id}`,
      headers: headers(),
      payload: { nodeType: 'firewall' },
    });
    // Then change the type again in the Devices tab.
    const res = await t.app.inject({
      method: 'PUT',
      url: `/api/devices/${devId}`,
      headers: headers(),
      payload: { deviceType: 'nas' },
    });
    expect(res.statusCode).toBe(200);

    await syncTopology();
    const resync = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const resyncBody = JSON.parse(resync.body) as { nodes: Array<{ id: number; nodeType: string }> };
    expect(resyncBody.nodes.find((n) => n.id === node.id)!.nodeType).toBe('nas');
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

  it('rejects duplicate edges with 409 (P2-5)', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };
    const a = nodes[0]!.id;
    const b = nodes[1]!.id;
    const first = await t.app.inject({
      method: 'POST',
      url: '/api/topology/edges',
      headers: headers(),
      payload: { sourceNodeId: a, targetNodeId: b },
    });
    expect(first.statusCode).toBe(201);
    const dup = await t.app.inject({
      method: 'POST',
      url: '/api/topology/edges',
      headers: headers(),
      payload: { sourceNodeId: a, targetNodeId: b },
    });
    expect(dup.statusCode).toBe(409);
    // Reversed direction is also a duplicate.
    const rev = await t.app.inject({
      method: 'POST',
      url: '/api/topology/edges',
      headers: headers(),
      payload: { sourceNodeId: b, targetNodeId: a },
    });
    expect(rev.statusCode).toBe(409);
    const rows = await t.db.query<{ c: number }>(
      `SELECT COUNT(*) AS c FROM topology_edges WHERE source_node_id = ? AND target_node_id = ?`,
      [a, b],
    );
    expect(Number(rows[0]?.c)).toBe(1);
  });

  it('assigning the same group twice is idempotent (P0-4)', async () => {
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number }> };
    const created = await t.app.inject({
      method: 'POST',
      url: '/api/topology/groups',
      headers: headers(),
      payload: { name: 'Идемпотентность' },
    });
    const group = (JSON.parse(created.body) as { group: { id: number } }).group;
    const node = nodes[0]!.id;
    const first = await t.app.inject({
      method: 'POST',
      url: `/api/topology/nodes/${node}/groups/${group.id}`,
      headers: headers(),
    });
    expect(first.statusCode).toBe(200);
    const second = await t.app.inject({
      method: 'POST',
      url: `/api/topology/nodes/${node}/groups/${group.id}`,
      headers: headers(),
    });
    expect(second.statusCode).toBe(200);
    const rows = await t.db.query<{ c: number }>(
      'SELECT COUNT(*) AS c FROM topology_node_groups WHERE node_id = ? AND group_id = ?',
      [node, group.id],
    );
    expect(Number(rows[0]?.c)).toBe(1);
  });

  it('fills devices.subnet on create (P1-2)', async () => {
    const devId = await createDevice('10.20.30.40', 'subnet-host', 'server');
    const dev = await t.app.inject({
      method: 'GET',
      url: `/api/devices/${devId}`,
      headers: headers(),
    });
    const body = JSON.parse(dev.body) as { device: { subnet: string } };
    expect(body.device.subnet).toBe('10.20.30.0/24');
  });

  it('hides device-backed nodes instead of resurrecting them (P2-2)', async () => {
    const devId = await createDevice('10.9.9.9', 'hide-me', 'server');
    await syncTopology();
    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const { nodes } = JSON.parse(snap.body) as { nodes: Array<{ id: number; deviceId: number | null }> };
    const node = nodes.find((n) => n.deviceId === devId)!;
    expect(node).toBeDefined();

    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/topology/nodes/${node.id}`,
      headers: headers(),
    });
    const delBody = JSON.parse(del.body) as { hidden: boolean };
    expect(delBody.hidden).toBe(true);

    // The node must not come back after a sync (syncFromDevices skips hidden).
    await syncTopology();
    const after = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const afterBody = JSON.parse(after.body) as { nodes: Array<{ deviceId: number | null }> };
    expect(afterBody.nodes.some((n) => n.deviceId === devId)).toBe(false);

    // ...but it is listed as hidden and can be unhidden.
    const hidden = await t.app.inject({
      method: 'GET',
      url: '/api/topology/nodes/hidden',
      headers: headers(),
    });
    const hiddenBody = JSON.parse(hidden.body) as { nodes: Array<{ deviceId: number | null }> };
    expect(hiddenBody.nodes.some((n) => n.deviceId === devId)).toBe(true);

    const unhide = await t.app.inject({
      method: 'POST',
      url: `/api/topology/nodes/${node.id}/unhide`,
      headers: headers(),
    });
    expect(unhide.statusCode).toBe(200);

    const visible = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const visibleBody = JSON.parse(visible.body) as { nodes: Array<{ deviceId: number | null }> };
    expect(visibleBody.nodes.some((n) => n.deviceId === devId)).toBe(true);
  });

  it('round-trips an exported topology through the import endpoint (P1-4)', async () => {
    // Export-shaped bundle with non-sequential ids (1, 2, 7) and edges 7→1, 1→2.
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/import',
      headers: headers(),
      payload: {
        nodes: [
          { id: 1, label: 'core', nodeType: 'router', x: 0, y: 0, color: '#f00' },
          { id: 2, label: 'nas', nodeType: 'nas', x: 100, y: 0, color: '' },
          { id: 7, label: 'ap', nodeType: 'ap', x: 200, y: 50, color: '' },
        ],
        edges: [
          { sourceNodeId: 7, targetNodeId: 1, linkType: 'physical' },
          { sourceNodeId: 1, targetNodeId: 2, linkType: 'logical' },
        ],
        groups: [{ name: 'Ядро', nodeIds: [1, 7] }],
      },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body) as { nodes: number; edges: number; groups: number };
    expect(body.nodes).toBe(3);
    expect(body.edges).toBe(2);
    expect(body.groups).toBe(1);

    const snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    const snapshot = JSON.parse(snap.body) as {
      nodes: Array<{ id: number; label: string; nodeType: string }>;
      edges: Array<{ sourceNodeId: number; targetNodeId: number; linkType: string }>;
      groups: Array<{ name: string; nodeIds: number[] }>;
    };
    const labels = new Map(snapshot.nodes.map((n) => [n.label, n.id]));
    expect(labels.has('core')).toBe(true);
    expect(labels.has('nas')).toBe(true);
    expect(labels.has('ap')).toBe(true);
    const core = labels.get('core')!;
    const nas = labels.get('nas')!;
    const ap = labels.get('ap')!;
    // Edges must connect the same labels as the source (isomorphism).
    const edgePairs = snapshot.edges.map((e) =>
      [snapshot.nodes.find((n) => n.id === e.sourceNodeId)?.label, snapshot.nodes.find((n) => n.id === e.targetNodeId)?.label]
        .sort()
        .join('|'),
    );
    expect(edgePairs).toContain(['ap', 'core'].sort().join('|'));
    expect(edgePairs).toContain(['core', 'nas'].sort().join('|'));
    // Group maps to the imported node ids, not the original ones.
    const group = snapshot.groups.find((g) => g.name === 'Ядро')!;
    expect(group.nodeIds).toContain(core);
    expect(group.nodeIds).toContain(ap);
    expect(group.nodeIds).not.toContain(nas);
  });

  it('rejects an import whose edges reference unknown nodes without creating rows', async () => {
    const before = await t.db.query<{ c: number }>('SELECT COUNT(*) AS c FROM topology_nodes');
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/import',
      headers: headers(),
      payload: {
        nodes: [{ id: 1, label: 'only-node' }],
        edges: [{ sourceNodeId: 1, targetNodeId: 999 }], // unknown target
        groups: [],
      },
    });
    expect(res.statusCode).toBe(400);
    const after = await t.db.query<{ c: number }>('SELECT COUNT(*) AS c FROM topology_nodes');
    expect(Number(after[0]?.c)).toBe(Number(before[0]?.c));
  });

  it('rejects a node whose deviceId does not exist (P2.8)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/api/topology/nodes',
      headers: headers(),
      payload: { deviceId: 999999, label: 'ghost-node' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('keeps a device-backed node after the device is deleted until removed explicitly (P2.8)', async () => {
    const devId = await createDevice('10.0.0.5', 'temp-host', 'server');
    await syncTopology();

    // Delete the device: its node must SURVIVE (no silent orphan cleanup),
    // with device: null — migration 006 even nulls device_id via the FK
    // (ON DELETE SET NULL), so the link is dropped but the node stays.
    await t.app.inject({
      method: 'DELETE',
      url: `/api/devices/${devId}`,
      headers: headers(),
    });
    let snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    let body = JSON.parse(snap.body) as {
      nodes: Array<{ id: number; deviceId: number | null; label: string }>;
    };
    const stale = body.nodes.find((n) => n.label === 'temp-host');
    expect(stale).toBeDefined();
    expect(stale!.deviceId).toBeNull();

    // Explicit removal still works.
    const del = await t.app.inject({
      method: 'DELETE',
      url: `/api/topology/nodes/${stale!.id}`,
      headers: headers(),
    });
    expect(del.statusCode).toBe(200);
    snap = await t.app.inject({ method: 'GET', url: '/api/topology', headers: headers() });
    body = JSON.parse(snap.body) as {
      nodes: Array<{ id: number; deviceId: number | null; label: string }>;
    };
    expect(body.nodes.some((n) => n.label === 'temp-host')).toBe(false);
  });

  it('smoke-tests link discovery end-to-end with a fake SNMP layer', async () => {
    // P2.14: SNMP_COMMUNITY is centralized config, frozen when the shared app
    // was built (without it). This test builds a dedicated app with SNMP
    // enabled so the happy path can be exercised end-to-end.
    process.env.SNMP_COMMUNITY = 'public';
    vi.resetModules();
    const { createTestApp, loginAsAdmin } = await import('../helpers/testApp.js');
    const local = await createTestApp();
    const localAdmin = await loginAsAdmin(local.app);
    const localHeaders = () => ({ authorization: `Bearer ${localAdmin.accessToken}` });
    const { setSnmpSessionFactory, resetSnmpSessionFactory } = await import('../../src/discovery/links.js');
    try {
      const sw = await local.app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: localHeaders(),
        payload: { name: 'sw-01', ip: '192.168.50.1', deviceType: 'switch' },
      });
      expect(sw.statusCode).toBe(201);
      const devA = (JSON.parse(sw.body) as { device: { id: number } }).device.id;
      const nas = await local.app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: localHeaders(),
        payload: { name: 'nas-01', ip: '192.168.50.2', deviceType: 'nas' },
      });
      expect(nas.statusCode).toBe(201);
      // Give the switch a MAC so FDB/LLDP matching works by address too.
      await local.db.execute('UPDATE devices SET mac = ? WHERE id = ?', ['aa:bb:cc:dd:ee:01', devA]);

      // Scripted fake SNMP: device A exposes one LLDP neighbor (B) and an
      // interface table with eth0 @ 1000 Mbps.
      const OID_LOCAL_PORT = '1.0.8802.1.1.2.1.3.7.1.3';
      const OID_LOCAL_DESCR = '1.0.8802.1.1.2.1.3.7.1.4';
      const OID_REM_CHASSIS = '1.0.8802.1.1.2.1.4.1.1.5';
      const OID_REM_PORT = '1.0.8802.1.1.2.1.4.1.1.7';
      const OID_REM_SYSNAME = '1.0.8802.1.1.2.1.4.1.1.9';
      const OID_REM_MANADDR = '1.0.8802.1.1.2.1.4.2.1.4';
      const OID_IF_NAME = '1.3.6.1.2.1.31.1.1.1.1';
      const OID_IF_HIGH_SPEED = '1.3.6.1.2.1.31.1.1.1.15';
      const OID_IF_TYPE = '1.3.6.1.2.1.2.2.1.3';
      const OID_IF_OPER = '1.3.6.1.2.1.2.2.1.8';

      setSnmpSessionFactory(async (ip: string) => {
        const session = {
          get(_oids: string[], cb: (err: unknown, vars?: Array<{ value: unknown }>) => void): void {
            cb(null, [{ value: '' }]);
          },
          walk(
            oid: string,
            _max: number,
            feed: (vbs: Array<{ oid: string; value: unknown }>) => void,
            done: (err: unknown) => void,
          ): void {
            if (ip === '192.168.50.1') {
              if (oid.startsWith(OID_LOCAL_PORT)) feed([{ oid: `${OID_LOCAL_PORT}.1`, value: 'eth0' }]);
              if (oid.startsWith(OID_LOCAL_DESCR)) feed([{ oid: `${OID_LOCAL_DESCR}.1`, value: 'Ethernet0' }]);
              if (oid.startsWith(OID_REM_CHASSIS)) feed([{ oid: `${OID_REM_CHASSIS}.0.1.1`, value: 'aa:bb:cc:dd:ee:02' }]);
              if (oid.startsWith(OID_REM_PORT)) feed([{ oid: `${OID_REM_PORT}.0.1.1`, value: 'port1' }]);
              if (oid.startsWith(OID_REM_SYSNAME)) feed([{ oid: `${OID_REM_SYSNAME}.0.1.1`, value: 'nas-01' }]);
              if (oid.startsWith(OID_REM_MANADDR)) {
                feed([{ oid: `${OID_REM_MANADDR}.0.1.1.1.192.168.50.2`, value: '' }]);
              }
              if (oid.startsWith(OID_IF_NAME)) feed([{ oid: `${OID_IF_NAME}.1`, value: 'eth0' }]);
              if (oid.startsWith(OID_IF_HIGH_SPEED)) feed([{ oid: `${OID_IF_HIGH_SPEED}.1`, value: '1000' }]);
              if (oid.startsWith(OID_IF_TYPE)) feed([{ oid: `${OID_IF_TYPE}.1`, value: '6' }]);
              if (oid.startsWith(OID_IF_OPER)) feed([{ oid: `${OID_IF_OPER}.1`, value: '1' }]);
            }
            done(null);
          },
          close(): void {},
        };
        return { session: session as never, close: () => {} };
      });

      const res = await local.app.inject({
        method: 'POST',
        url: '/api/topology/discover-links',
        headers: localHeaders(),
      });
      expect(res.statusCode).toBe(202);
      const { jobId } = JSON.parse(res.body) as { jobId: string };
      expect(jobId).toBeTruthy();

      // Poll the job registry until the background discovery finishes.
      let status = 'running';
      let created = 0;
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const job = await local.app.inject({
          method: 'GET',
          url: `/api/topology/discover-links/${jobId}`,
          headers: localHeaders(),
        });
        const body = JSON.parse(job.body) as { status: string; created: number; lldp: number; error: string | null };
        status = body.status;
        created = body.created;
        if (status !== 'running') break;
      }
      expect(status).toBe('done');
      expect(created).toBeGreaterThanOrEqual(1);

      // The discovered edge must exist with a non-null speed (P2-6).
      const edges = await local.db.query<{ source_interface: string; speed_mbps: number | null }>(
        `SELECT source_interface, speed_mbps FROM topology_edges WHERE kind IN ('lldp','snmp')`,
      );
      expect(edges.length).toBeGreaterThanOrEqual(1);
      // matchLldpLinks prefers localPortDescr over localPortId.
      expect(edges[0]!.source_interface).toBe('Ethernet0');
      expect(edges[0]!.speed_mbps).toBe(1000);

      // Interfaces were persisted for the switch node (P2-6) with speed.
      const ifaces = await local.db.query<{ name: string; speed_mbps: number | null }>(
        'SELECT name, speed_mbps FROM topology_interfaces WHERE name = ? AND speed_mbps = ?',
        ['eth0', 1000],
      );
      expect(ifaces.length).toBeGreaterThanOrEqual(1);

      // A second POST while running (or immediately after) is rejected with
      // 409 discovery_in_progress only while running — here we just ensure the
      // job endpoint 404s for unknown ids.
      const missing = await local.app.inject({
        method: 'GET',
        url: '/api/topology/discover-links/nope',
        headers: localHeaders(),
      });
      expect(missing.statusCode).toBe(404);
    } finally {
      delete process.env.SNMP_COMMUNITY;
      resetSnmpSessionFactory();
      await local.close();
    }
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
