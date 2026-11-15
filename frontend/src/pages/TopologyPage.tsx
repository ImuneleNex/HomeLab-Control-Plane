import { useCallback, useEffect } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MiniMap,
  addEdge,
  useNodesState,
  useEdgesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { api } from '../api/client';
import { useToast } from '../components/Toast';
import { useAsync } from '../lib/useAsync';

type TopologyData = {
  id: number;
  label: string;
  nodeType: string;
  color: string;
  // React Flow's Node<T> requires data to satisfy Record<string, unknown>.
  [key: string]: unknown;
};

const TYPE_COLORS: Record<string, string> = {
  router: '#f0883e',
  switch: '#d29922',
  server: '#3fb950',
  nas: '#58a6ff',
  workstation: '#bc8cff',
  iot: '#8b949e',
  unknown: '#8b949e',
};

function nodeColor(nodeType: string): string {
  return TYPE_COLORS[nodeType] ?? TYPE_COLORS.unknown!;
}

function TopologyNodeComponent({ data }: NodeProps<Node<{ label: string; nodeType: string; color: string }>>) {
  return (
    <div className="topo-node" style={{ borderColor: data.color }}>
      <div>{data.label}</div>
      <div className="kind">{data.nodeType}</div>
    </div>
  );
}

export function TopologyPage() {
  const toast = useToast();
  const { data } = useAsync(() => api.topology(), []);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<TopologyData>>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  // Rebuild the flow graph whenever the server snapshot changes.
  useEffect(() => {
    if (!data) return;
    setNodes(
      data.nodes.map((n) => ({
        id: `n-${n.id}`,
        type: 'topoNode',
        position: { x: n.x, y: n.y },
        data: { id: n.id, label: n.label, nodeType: n.nodeType, color: n.color || nodeColor(n.nodeType) },
      })),
    );
    setEdges(
      data.edges.map((e) => ({
        id: `e-${e.id}`,
        source: `n-${e.sourceNodeId}`,
        target: `n-${e.targetNodeId}`,
        label: e.label || undefined,
        animated: true,
      })),
    );
  }, [data, setNodes, setEdges]);

  const onConnect = useCallback(
    (conn: Connection) => {
      if (!conn.source || !conn.target) return;
      const sourceId = Number(conn.source.replace('n-', ''));
      const targetId = Number(conn.target.replace('n-', ''));
      void api
        .createTopologyEdge({ sourceNodeId: sourceId, targetNodeId: targetId })
        .then(() => {
          setEdges((eds) => addEdge({ ...conn, animated: true }, eds));
          toast.ok('Связь добавлена');
        })
        .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка'));
    },
    [setEdges, toast],
  );

  const persistLayout = useCallback(() => {
    const positions = nodes.map((n) => ({ id: Number(n.id.replace('n-', '')), x: n.position.x, y: n.position.y }));
    void api
      .saveTopologyLayout(positions)
      .catch((err) => toast.err(err instanceof Error ? err.message : 'Ошибка сохранения'));
  }, [nodes, toast]);

  if (data === null) {
    return <div className="center">Загрузка топологии…</div>;
  }

  return (
    <div>
      <h1>Топология сети</h1>
      <div className="muted small" style={{ marginBottom: 12 }}>
        Перетаскивайте узлы — позиции сохраняются автоматически. Соедините узлы, перетащив от одного к другому.
      </div>
      <div className="topology-wrap">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeDragStop={persistLayout}
          fitView
          nodeTypes={{ topoNode: TopologyNodeComponent }}
          proOptions={{ hideAttribution: true }}
        >
          <Background gap={24} />
          <Controls />
          <MiniMap
            nodeColor={(n) => (n.data?.color as string) || '#58a6ff'}
            maskColor="rgba(13,17,23,0.7)"
          />
        </ReactFlow>
      </div>
    </div>
  );
}
