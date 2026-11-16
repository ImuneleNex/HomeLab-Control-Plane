import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  Panel,
  addEdge,
  useNodesState,
  useEdgesState,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api } from '../api/client';
import { useToast } from '../components/Toast';
import { Spinner } from '../components/Spinner';
import { useAuth } from '../auth/store';
import { useAsync } from '../lib/useAsync';
import { useEvents } from '../ws/useEvents';
import type { TopologySnapshot } from '../api/types';
import { TopologyNodeComponent, type TopologyFlowNode } from '../topology/TopologyNode';
import { DetailPanel } from '../topology/DetailPanel';
import { Toolbar, DEFAULT_FILTERS, type TopologyFilters } from '../topology/Toolbar';
import { ContextMenu, type ContextMenuState } from '../topology/ContextMenu';
import { applyLayout, type LayoutKind } from '../topology/layout';
import {
  buildGraphML,
  buildSvg,
  downloadBlob,
  exportPng,
  parseTopologyImport,
  serializeTopologyJson,
  type ExportFormat,
} from '../topology/export';
import { typeColor } from '../topology/constants';

const SAVE_DELAY_MS = 800;

function toFlowNode(n: TopologySnapshot['nodes'][number]): TopologyFlowNode {
  return {
    id: `n-${n.id}`,
    type: 'topoNode',
    position: { x: n.x, y: n.y },
    data: {
      nodeId: n.id,
      label: n.label,
      nodeType: n.nodeType,
      color: n.color || typeColor(n.nodeType),
      status: n.device?.status,
      ip: n.device?.ip,
      vendor: n.device?.vendor,
      model: n.device?.model,
      isManual: n.deviceId === null,
    },
  };
}

function toFlowEdge(e: TopologySnapshot['edges'][number]): Edge<{ kind: string; speedMbps: number | null }> {
  return {
    id: `e-${e.id}`,
    source: `n-${e.sourceNodeId}`,
    target: `n-${e.targetNodeId}`,
    label: e.label || undefined,
    data: { kind: e.kind, speedMbps: e.speedMbps },
    style: {
      stroke: e.kind === 'manual' ? '#d29922' : '#58a6ff',
      strokeWidth: e.kind === 'manual' ? 1.5 : 2,
    },
    markerEnd: undefined,
  };
}

function TopologyInner() {
  const toast = useToast();
  const { user } = useAuth();
  const canWrite = user?.role === 'admin' || user?.role === 'operator';

  const { data, run } = useAsync<TopologySnapshot>(() => api.topology(), []);
  const { subscribe } = useEvents();

  const [nodes, setNodes, onNodesChange] = useNodesState<TopologyFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [filters, setFilters] = useState<TopologyFilters>(DEFAULT_FILTERS);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [context, setContext] = useState<ContextMenuState | null>(null);
  const [layoutBusy, setLayoutBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const saveTimer = useRef<number | null>(null);

  // Rebuild the graph whenever the server snapshot changes.
  useEffect(() => {
    if (!data) return;
    setNodes(data.nodes.map(toFlowNode));
    setEdges(data.edges.map(toFlowEdge));
  }, [data, setNodes, setEdges]);

  // Live refresh on topology events over WS.
  useEffect(() => {
    const unsubscribe = subscribe((e) => {
      if (e.type.startsWith('topology.')) void run().catch(() => {});
    });
    return unsubscribe;
  }, [subscribe, run]);

  // Filtering
  const visibleNodeIds = useMemo(() => {
    const { types, statuses, search, subnet, groupId } = filters;
    const q = search.trim().toLowerCase();
    return new Set(
      (data?.nodes ?? []).filter((n) => {
        if (types.length > 0 && !types.includes(n.nodeType)) return false;
        if (statuses.length > 0) {
          const st = n.device?.status ?? 'unknown';
          if (!statuses.includes(st)) return false;
        }
        if (subnet && n.device?.subnet !== subnet) return false;
        if (groupId !== null && !(data?.groups ?? []).find((g) => g.id === groupId)?.nodeIds.includes(n.id)) {
          return false;
        }
        if (q) {
          const hay = `${n.label} ${n.device?.ip ?? ''} ${n.device?.hostname ?? ''} ${n.device?.vendor ?? ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      }).map((n) => `n-${n.id}`),
    );
  }, [data, filters]);

  const filteredNodes = useMemo(
    () => nodes.filter((n) => visibleNodeIds.has(n.id)),
    [nodes, visibleNodeIds],
  );
  const filteredEdges = useMemo(
    () => edges.filter((e) => visibleNodeIds.has(e.source) && visibleNodeIds.has(e.target)),
    [edges, visibleNodeIds],
  );

  const subnets = useMemo(() => (data?.subnets ?? []).map((s) => s.subnet), [data]);
  const groups = useMemo(() => data?.groups ?? [], [data]);

  // ---- layout persistence (debounced) ----
  const persistLayout = useCallback(
    (ns: Node[]) => {
      const positions = ns
        .filter((n) => !Number.isNaN(n.position.x) && !Number.isNaN(n.position.y))
        .map((n) => ({ id: Number(n.id.replace('n-', '')), x: Math.round(n.position.x), y: Math.round(n.position.y) }));
      if (positions.length === 0) return;
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => {
        void api
          .saveTopologyLayout(positions)
          .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка сохранения позиций'));
      }, SAVE_DELAY_MS);
    },
    [toast],
  );

  const onNodesChangeHandler = useCallback(
    (changes: NodeChange<TopologyFlowNode>[]) => {
      onNodesChange(changes);
      const drags = changes.filter(
        (c): c is Extract<NodeChange<TopologyFlowNode>, { type: 'position' }> =>
          c.type === 'position' && c.dragging === false,
      );
      if (drags.length > 0) {
        const moved = new Set(drags.map((d) => d.id));
        const ns = nodes.filter((n) => moved.has(n.id));
        if (ns.length > 0) persistLayout(ns);
      }
    },
    [onNodesChange, nodes, persistLayout],
  );

  const onEdgesChangeHandler = useCallback(
    (changes: EdgeChange[]) => {
      // Only allow deletions via explicit user action (context menu), not
      // by drag — keep the default removal handling otherwise.
      onEdgesChange(changes.filter((c) => c.type !== 'remove'));
    },
    [onEdgesChange],
  );

  // ---- connect (manual link creation) ----
  const onConnect = useCallback(
    (conn: Connection) => {
      if (!canWrite) {
        toast.err('Недостаточно прав для изменения топологии');
        return;
      }
      if (!conn.source || !conn.target) return;
      const sourceNodeId = Number(conn.source.replace('n-', ''));
      const targetNodeId = Number(conn.target.replace('n-', ''));
      if (sourceNodeId === targetNodeId) {
        toast.err('Нельзя соединить узел с самим собой');
        return;
      }
      void api
        .createTopologyEdge({ sourceNodeId, targetNodeId })
        .then(({ edge }) => {
          setEdges((eds) => addEdge(toFlowEdge(edge), eds));
          toast.ok('Связь добавлена');
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка создания связи'));
    },
    [canWrite, setEdges, toast, run],
  );

  // ---- node interactions ----
  const openNode = useCallback((id: string) => setDetailId(Number(id.replace('n-', ''))), []);

  const onNodeClick = useCallback(
    (_: unknown, node: Node) => {
      openNode(node.id);
      setContext(null);
    },
    [openNode],
  );

  const onPaneClick = useCallback(() => {
    setContext(null);
    setDetailId(null);
  }, []);

  const onNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      event.preventDefault();
      const flow = document.querySelector('.topology-wrap')?.getBoundingClientRect();
      const x = flow ? event.clientX - flow.left : event.clientX;
      const y = flow ? event.clientY - flow.top : event.clientY;
      const d = node.data as TopologyFlowNode['data'];
      setContext({ x, y, nodeId: d.nodeId, label: d.label, nodeType: d.nodeType });
      setDetailId(null);
    },
    [],
  );

  const renameNode = useCallback(
    (id: number, label: string) => {
      if (!canWrite) return;
      void api
        .updateTopologyNode(id, { label })
        .then(() => {
          toast.ok('Узел переименован');
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [canWrite, toast, run],
  );

  const retypeNode = useCallback(
    (id: number, nodeType: string) => {
      if (!canWrite) return;
      void api
        .updateTopologyNode(id, { nodeType })
        .then(() => {
          toast.ok('Тип узла обновлён');
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [canWrite, toast, run],
  );

  const deleteNode = useCallback(
    (id: number) => {
      if (!canWrite) return;
      if (!window.confirm('Удалить узел и все связанные связи?')) return;
      void api
        .deleteTopologyNode(id)
        .then(() => {
          toast.ok('Узел удалён');
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [canWrite, toast, run],
  );

  const assignGroup = useCallback(
    (nodeId: number, groupId: number) => {
      if (!canWrite) return;
      void api
        .assignNodeToGroup(nodeId, groupId)
        .then(() => {
          toast.ok('Узел добавлен в группу');
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [canWrite, toast, run],
  );

  const unassignGroup = useCallback(
    (nodeId: number, groupId: number) => {
      if (!canWrite) return;
      void api
        .unassignNodeFromGroup(nodeId, groupId)
        .then(() => {
          toast.ok('Узел исключён из группы');
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [canWrite, toast, run],
  );

  // ---- layouts ----
  const { fitView } = useReactFlow();
  const runLayout = useCallback(
    (kind: LayoutKind) => {
      if (!canWrite && kind !== 'manual') {
        toast.err('Недостаточно прав для раскладки');
        return;
      }
      setLayoutBusy(true);
      const result = applyLayout(kind, filteredNodes, filteredEdges);
      setNodes((ns) =>
        ns.map((n) => {
          const p = result.positions.get(n.id);
          return p ? { ...n, position: { x: p.x, y: p.y } } : n;
        }),
      );
      persistLayout(
        nodes.map((n) => {
          const p = result.positions.get(n.id);
          return p ? { ...n, position: { x: p.x, y: p.y } } : n;
        }),
      );
      window.setTimeout(() => void fitView({ padding: 0.2, duration: 400 }), 50);
      setLayoutBusy(false);
    },
    [canWrite, filteredNodes, filteredEdges, setNodes, nodes, persistLayout, fitView, toast],
  );

  // ---- discovery ----
  const runDiscovery = useCallback(() => {
    if (!canWrite) {
      toast.err('Недостаточно прав');
      return;
    }
    setDiscovering(true);
    void api
      .discoverLinks()
      .then((res) => {
        toast.ok(res.message || 'Обнаружение связей запущено');
        // Discovery runs asynchronously server-side; poll the snapshot a few
        // times so newly found edges show up, then stop.
        let polls = 0;
        const timer = window.setInterval(() => {
          polls++;
          void api
            .topology()
            .then(() => {
              if (polls >= 3) {
                window.clearInterval(timer);
                setDiscovering(false);
                toast.ok('Связи обновлены');
                void run().catch(() => {});
              }
            })
            .catch(() => {});
        }, 4000);
      })
      .catch((err) => {
        setDiscovering(false);
        toast.err(err instanceof Error ? err.message : 'Ошибка обнаружения');
      });
  }, [canWrite, toast, run]);

  // ---- export / import ----
  const { getViewport } = useReactFlow();
  const doExport = useCallback(
    (format: ExportFormat) => {
      const vp = getViewport();
      const width = 1600;
      const height = 1000;
      const base = new Date().toISOString().slice(0, 10);
      if (format === 'svg') {
        const svg = buildSvg(filteredNodes, filteredEdges, width, height);
        downloadBlob(new Blob([svg], { type: 'image/svg+xml' }), `topology-${base}.svg`);
      } else if (format === 'graphml') {
        const graphml = buildGraphML(filteredNodes, filteredEdges);
        downloadBlob(new Blob([graphml], { type: 'application/xml' }), `topology-${base}.graphml`);
      } else if (format === 'json') {
        const payload = serializeTopologyJson(data?.nodes ?? [], data?.edges ?? [], groups);
        downloadBlob(new Blob([payload], { type: 'application/json' }), `topology-${base}.json`);
      } else if (format === 'png') {
        void exportPng(filteredNodes, filteredEdges, vp, width, height).catch((err) =>
          toast.err(err instanceof Error ? err.message : 'Ошибка экспорта PNG'),
        );
      }
    },
    [filteredNodes, filteredEdges, data, groups, getViewport, toast],
  );

  const doImport = useCallback(
    (text: string) => {
      if (!canWrite) {
        toast.err('Недостаточно прав для импорта');
        return;
      }
      const parsed = parseTopologyImport(text);
      // Import nodes first, then map imported node indices to created ids.
      void (async () => {
        const idMap = new Map<number, number>();
        for (const n of parsed.nodes) {
          const { node } = await api.createTopologyNode({
            label: n.label,
            nodeType: n.nodeType,
            x: n.x,
            y: n.y,
            color: n.color,
          });
          idMap.set(idMap.size, node.id);
        }
        for (const e of parsed.edges) {
          const s = idMap.get(e.sourceNodeId);
          const t = idMap.get(e.targetNodeId);
          if (s === undefined || t === undefined) continue;
          await api.createTopologyEdge({
            sourceNodeId: s,
            targetNodeId: t,
            label: e.label,
            linkType: e.linkType,
          });
        }
        for (const g of parsed.groups) {
          const { group } = await api.createTopologyGroup({ name: g.name, description: g.description, color: g.color });
          for (const nid of g.nodeIds ?? []) {
            const mapped = idMap.get(nid);
            if (mapped !== undefined) await api.assignNodeToGroup(mapped, group.id);
          }
        }
        toast.ok('Импорт завершён');
        void run().catch(() => {});
      })().catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка импорта'));
    },
    [canWrite, toast, run],
  );

  // ---- edge deletion via context menu on edges ----
  const onEdgeContextMenu = useCallback(
    (event: React.MouseEvent, edge: Edge) => {
      if (!canWrite) return;
      event.preventDefault();
      if (!window.confirm('Удалить выбранную связь?')) return;
      const id = Number(edge.id.replace('e-', ''));
      void api
        .deleteTopologyEdge(id)
        .then(() => {
          setEdges((eds) => eds.filter((e) => e.id !== edge.id));
          toast.ok('Связь удалена');
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [canWrite, setEdges, toast],
  );

  if (data === null) {
    return <Spinner label="Загрузка топологии…" />;
  }

  return (
    <div>
      <h1>Топология сети</h1>
      <div className="muted small" style={{ marginBottom: 12 }}>
        Перетаскивайте узлы — позиции сохраняются автоматически. Правый клик по узлу — действия.
        {!canWrite && ' Режим просмотра: изменения недоступны.'}
      </div>

      <Toolbar
        filters={filters}
        onFilters={setFilters}
        subnets={subnets}
        groups={groups}
        canWrite={canWrite}
        layoutBusy={layoutBusy}
        onLayout={runLayout}
        onDiscover={runDiscovery}
        onExport={doExport}
        onImport={doImport}
      />

      <div className="topology-wrap">
        <ReactFlow
          nodes={filteredNodes}
          edges={filteredEdges}
          onNodesChange={onNodesChangeHandler}
          onEdgesChange={onEdgesChangeHandler}
          onConnect={onConnect}
          onNodeClick={onNodeClick}
          onPaneClick={onPaneClick}
          onNodeContextMenu={onNodeContextMenu}
          onEdgeContextMenu={onEdgeContextMenu}
          onNodeDragStop={() => {}}
          fitView
          nodeTypes={{ topoNode: TopologyNodeComponent }}
          proOptions={{ hideAttribution: true }}
          defaultEdgeOptions={{ type: 'smoothstep', animated: false }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1} />
          <Controls />
          <MiniMap
            pannable
            zoomable
            nodeColor={(n) => (n.data?.color as string) || '#58a6ff'}
            maskColor="rgba(13,17,23,0.7)"
          />
          {groups.filter((g) => g.color).map((g) => (
            <Panel key={g.id} position="bottom-left" style={{ margin: 8 }}>
              <span
                className="topo-group-legend"
                style={{ borderLeftColor: g.color }}
                title={g.description || g.name}
              >
                {g.name} · {g.nodeIds.length}
              </span>
            </Panel>
          ))}
        </ReactFlow>
      </div>

      {detailId !== null && (
        <DetailPanel
          nodeId={detailId}
          label={nodes.find((n) => Number(n.id.replace('n-', '')) === detailId)?.data.label ?? 'Узел'}
          onClose={() => setDetailId(null)}
          onChanged={() => void run().catch(() => {})}
        />
      )}

      {context && (
        <ContextMenu
          state={context}
          groups={groups}
          canWrite={canWrite}
          onClose={() => setContext(null)}
          onRename={(label) => renameNode(context.nodeId, label)}
          onChangeType={(t) => retypeNode(context.nodeId, t)}
          onDelete={() => deleteNode(context.nodeId)}
          onAssignGroup={(g) => assignGroup(context.nodeId, g)}
          onUnassignGroup={(g) => unassignGroup(context.nodeId, g)}
        />
      )}

      {discovering && (
        <div className="topo-discover">
          <Spinner label="Обнаружение связей (LLDP + Bridge MIB)…" />
        </div>
      )}
    </div>
  );
}

export function TopologyPage() {
  return (
    <ReactFlowProvider>
      <TopologyInner />
    </ReactFlowProvider>
  );
}
