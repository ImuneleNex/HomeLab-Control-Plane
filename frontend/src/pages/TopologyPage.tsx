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
  useNodesInitialized,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api, ApiError } from '../api/client';
import type { TopologyNode, TopologySnapshot } from '../api/types';
import { useToast } from '../components/Toast';
import { ErrorState } from '../components/ErrorState';
import { Spinner } from '../components/Spinner';
import { useAuth } from '../auth/store';
import { useAsync } from '../lib/useAsync';
import { useEvents } from '../ws/useEvents';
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
  type ImportedTopology,
} from '../topology/export';
import {
  collectFinalPositions,
  createDebouncedSaver,
  type DebouncedSaver,
  type NodePosition,
} from '../topology/persist';
import { typeColor } from '../topology/constants';

const SAVE_DELAY_MS = 800;
/** Upper bound for waiting on a discovery job (P2-3). */
const DISCOVER_TIMEOUT_MS = 120_000;
const DISCOVER_POLL_MS = 1000;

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

  const { data, error: errData, run } = useAsync<TopologySnapshot>(() => api.topology(), []);
  const { subscribe } = useEvents();

  const [nodes, setNodes, onNodesChange] = useNodesState<TopologyFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [filters, setFilters] = useState<TopologyFilters>(DEFAULT_FILTERS);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [context, setContext] = useState<ContextMenuState | null>(null);
  const [layoutBusy, setLayoutBusy] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [importing, setImporting] = useState(false);
  const [hiddenNodes, setHiddenNodes] = useState<TopologyNode[]>([]);
  const [showHidden, setShowHidden] = useState(false);

  // Debounced layout saver — created once; payload is the FINAL drag positions
  // computed straight from the node changes (P1-3), never from the render
  // closure.
  const saverRef = useRef<DebouncedSaver<NodePosition[]> | null>(null);
  if (saverRef.current === null) {
    saverRef.current = createDebouncedSaver((positions) => {
      void api
        .saveTopologyLayout(positions)
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка сохранения позиций'));
    }, SAVE_DELAY_MS);
  }
  useEffect(() => {
    const saver = saverRef.current;
    return () => saver?.flush();
  }, []);

  // Rebuild the graph whenever the server snapshot changes.
  useEffect(() => {
    if (!data) return;
    setNodes(data.nodes.map(toFlowNode));
    setEdges(data.edges.map(toFlowEdge));
  }, [data, setNodes, setEdges]);

  // Load the list of hidden device nodes alongside each snapshot (P2-2).
  useEffect(() => {
    if (!data) return;
    void api
      .hiddenNodes()
      .then(({ nodes: hidden }) => setHiddenNodes(hidden))
      .catch(() => setHiddenNodes([]));
  }, [data]);

  // Live refresh on topology events over WS.
  useEffect(() => {
    const unsubscribe = subscribe((e) => {
      // Topology events and device edits (type changes in the Devices tab)
      // both feed topology nodes, so refresh on either.
      if (e.type.startsWith('topology.') || e.type === 'device.updated') void run().catch(() => {});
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

  // ---- P3-6: fit the graph once per load, after the nodes are measured ----
  const { fitView } = useReactFlow();
  const nodesInitialized = useNodesInitialized({ includeHiddenNodes: false });
  const fittedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!data || !nodesInitialized) return;
    const key = data.updatedAt;
    if (fittedKey.current === key) return;
    fittedKey.current = key;
    window.requestAnimationFrame(() => {
      // Tighter padding on phones so nodes stay inside the visible map.
      const compact = window.matchMedia('(max-width: 640px)').matches;
      void fitView({ padding: compact ? 0.1 : 0.2, maxZoom: 1, duration: 400 });
    });
  }, [data, nodesInitialized, fitView]);

  // ---- layout persistence (P1-3: final positions straight from changes) ----
  const onNodesChangeHandler = useCallback(
    (changes: NodeChange<TopologyFlowNode>[]) => {
      // Node removal is server-driven only (the context menu / detail panel
      // call DELETE /api/topology/nodes/:id). ReactFlow's default keyboard
      // deletion (Backspace/Delete) would drop the node from local state
      // while it stays in the database — it reappears on the next snapshot.
      // Edges already guard this; nodes now do too.
      onNodesChange(changes.filter((c) => c.type !== 'remove'));
      const positions = collectFinalPositions(changes, (id) => Number(id.replace('n-', '')));
      if (positions.length > 0) saverRef.current?.schedule(positions);
    },
    [onNodesChange],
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
        .catch((err) => {
          // P2-5: a duplicate pair returns 409 — show the real reason instead
          // of a success toast.
          if (err instanceof ApiError && err.statusCode === 409) {
            toast.err(`Связь уже существует: ${err.message}`);
          } else {
            toast.err(err instanceof Error ? err.message : 'Ошибка создания связи');
          }
        });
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
    setShowHidden(false);
  }, []);

  // P2-1: use viewport coordinates (clientX/clientY); the menu is
  // position: fixed and clamps itself to the viewport.
  const onNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      event.preventDefault();
      const d = node.data as TopologyFlowNode['data'];
      setContext({
        x: event.clientX,
        y: event.clientY,
        nodeId: d.nodeId,
        label: d.label,
        nodeType: d.nodeType,
        isManual: d.isManual !== false,
      });
      setDetailId(null);
    },
    [],
  );

  // Touch alternative to right-click: the «⋯» button in the detail panel opens
  // the same context menu, centred so it never lands off-screen on phones.
  const openNodeMenu = useCallback(
    (nodeId: number) => {
      const node = nodes.find((n) => Number(n.id.replace('n-', '')) === nodeId);
      if (!node) return;
      const d = node.data as TopologyFlowNode['data'];
      setDetailId(null);
      setContext({
        x: Math.round(window.innerWidth / 2),
        y: Math.round(window.innerHeight / 2),
        nodeId: d.nodeId,
        label: d.label,
        nodeType: d.nodeType,
        isManual: d.isManual !== false,
      });
    },
    [nodes],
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

  // P2-2: device-backed nodes are hidden (never deleted from inventory).
  const hideNode = useCallback(
    (id: number) => {
      if (!canWrite) return;
      if (!window.confirm('Скрыть узел с карты? Устройство останется в инвентаре.')) return;
      void api
        .deleteTopologyNode(id)
        .then(() => {
          toast.ok('Узел скрыт');
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [canWrite, toast, run],
  );

  const unhideNode = useCallback(
    (id: number) => {
      if (!canWrite) return;
      void api
        .unhideNode(id)
        .then(() => {
          toast.ok('Узел возвращён на карту');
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
      const positions: NodePosition[] = [];
      for (const n of nodes) {
        const p = result.positions.get(n.id);
        if (p) positions.push({ id: Number(n.id.replace('n-', '')), x: Math.round(p.x), y: Math.round(p.y) });
      }
      if (positions.length > 0) saverRef.current?.schedule(positions);
      window.setTimeout(() => void fitView({ padding: 0.2, duration: 400 }), 50);
      setLayoutBusy(false);
    },
    [canWrite, filteredNodes, filteredEdges, setNodes, nodes, fitView, toast],
  );

  // ---- discovery (P2-3: job registry + polling) ----
  const runDiscovery = useCallback(() => {
    if (!canWrite) {
      toast.err('Недостаточно прав');
      return;
    }
    if (discovering) return; // button is disabled anyway
    setDiscovering(true);
    void api
      .discoverLinks()
      .then(({ jobId }) => {
        const startedAt = Date.now();
        const timer = window.setInterval(() => {
          if (Date.now() - startedAt > DISCOVER_TIMEOUT_MS) {
            window.clearInterval(timer);
            setDiscovering(false);
            toast.err('Таймаут обнаружения связей — задача всё ещё выполняется');
            return;
          }
          void api
            .discoverJob(jobId)
            .then((job) => {
              if (job.status === 'done') {
                window.clearInterval(timer);
                setDiscovering(false);
                toast.ok(`Связи обновлены: LLDP ${job.lldp}, MAC ${job.mac}, создано ${job.created}`);
                // P3.2: link discovery can surface new devices — reconcile them
                // into nodes immediately, then refresh the snapshot.
                void api
                  .syncTopology()
                  .catch(() => {})
                  .finally(() => void run().catch(() => {}));
              } else if (job.status === 'error') {
                window.clearInterval(timer);
                setDiscovering(false);
                toast.err(job.error || 'Ошибка обнаружения связей');
              }
            })
            .catch(() => {
              // transient poll failure — keep polling until the timeout
            });
        }, DISCOVER_POLL_MS);
      })
      .catch((err) => {
        setDiscovering(false);
        toast.err(err instanceof Error ? err.message : 'Ошибка запуска обнаружения');
      });
  }, [canWrite, discovering, toast, run]);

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
        // P3-2: JSON export honours the same filters as SVG/GraphML/PNG.
        const visible = new Set(visibleNodeIds);
        const jsonNodes = (data?.nodes ?? []).filter((n) => visible.has(`n-${n.id}`));
        const jsonEdges = (data?.edges ?? []).filter(
          (e) => visible.has(`n-${e.sourceNodeId}`) && visible.has(`n-${e.targetNodeId}`),
        );
        // Group membership must be filtered too: the import validator rejects
        // a bundle whose group references a node missing from the file, so an
        // unfiltered `groups` list made every filtered export impossible to
        // re-import while a filter was active.
        const jsonGroups = (groups ?? []).map((g) => ({
          ...g,
          nodeIds: (g.nodeIds ?? []).filter((id) => visible.has(`n-${id}`)),
        }));
        const payload = serializeTopologyJson(jsonNodes, jsonEdges, jsonGroups);
        downloadBlob(new Blob([payload], { type: 'application/json' }), `topology-${base}.json`);
      } else if (format === 'png') {
        void exportPng(filteredNodes, filteredEdges, vp, width, height).catch((err) =>
          toast.err(err instanceof Error ? err.message : 'Ошибка экспорта PNG'),
        );
      }
    },
    [filteredNodes, filteredEdges, data, groups, visibleNodeIds, getViewport, toast],
  );

  // P1-4/P3-3: batch import — full client-side validation, then one
  // transactional backend call. No partial rows on failure.
  const doImport = useCallback(
    (text: string) => {
      if (!canWrite) {
        toast.err('Недостаточно прав для импорта');
        return;
      }
      let parsed: ImportedTopology;
      try {
        parsed = parseTopologyImport(text);
      } catch (err) {
        toast.err(err instanceof Error ? err.message : 'Ошибка импорта');
        return;
      }
      setImporting(true);
      void api
        .importTopology(parsed)
        .then((res) => {
          toast.ok(`Импорт завершён: узлов ${res.nodes}, связей ${res.edges}, групп ${res.groups}`);
          void run().catch(() => {});
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка импорта'))
        .finally(() => setImporting(false));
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

  if (errData !== null && data === null) {
    return <ErrorState error={errData} onRetry={() => void run().catch(() => {})} />;
  }
  if (data === null) {
    return <Spinner label="Загрузка топологии…" />;
  }

  return (
    <div>
      <h1>Топология сети</h1>
      <div className="muted small" style={{ marginBottom: 12 }}>
        Перетаскивайте узлы — позиции сохраняются автоматически. Правый клик по узлу — действия.
        Экспорт JSON/PNG/SVG/GraphML отражает текущие фильтры.
        {!canWrite && ' Режим просмотра: изменения недоступны.'}
      </div>

      <Toolbar
        filters={filters}
        onFilters={setFilters}
        subnets={subnets}
        groups={groups}
        canWrite={canWrite}
        layoutBusy={layoutBusy}
        discovering={discovering}
        importing={importing}
        hiddenCount={hiddenNodes.length}
        onShowHidden={() => setShowHidden((s) => !s)}
        onLayout={runLayout}
        onDiscover={runDiscovery}
        onExport={doExport}
        onImport={doImport}
      />

      {showHidden && (
        <div className="topo-hidden-panel">
          <div className="topo-hidden-title">
            Скрытые узлы устройств
            <button className="btn tiny ghost" onClick={() => setShowHidden(false)}>✕</button>
          </div>
          {hiddenNodes.length === 0 && <div className="muted small">Нет скрытых узлов</div>}
          {hiddenNodes.map((n) => (
            <div key={n.id} className="topo-hidden-row">
              <span>
                {n.label}
                {n.device?.ip ? <span className="mono muted small"> {n.device.ip}</span> : null}
              </span>
              {canWrite && (
                <button className="btn tiny" onClick={() => unhideNode(n.id)}>Вернуть на карту</button>
              )}
            </div>
          ))}
        </div>
      )}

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

        {context && (
          <ContextMenu
            state={context}
            groups={groups}
            canWrite={canWrite}
            onClose={() => setContext(null)}
            onRename={(label) => renameNode(context.nodeId, label)}
            onChangeType={(t) => retypeNode(context.nodeId, t)}
            onHide={context.isManual ? undefined : () => hideNode(context.nodeId)}
            onDelete={() => deleteNode(context.nodeId)}
            onAssignGroup={(g) => assignGroup(context.nodeId, g)}
            onUnassignGroup={(g) => unassignGroup(context.nodeId, g)}
          />
        )}
      </div>

      {detailId !== null && (
        <DetailPanel
          nodeId={detailId}
          label={nodes.find((n) => Number(n.id.replace('n-', '')) === detailId)?.data.label ?? 'Узел'}
          onClose={() => setDetailId(null)}
          onChanged={() => void run().catch(() => {})}
          onMenu={canWrite ? () => openNodeMenu(detailId) : undefined}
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
