import { memo } from 'react';
import { Handle, Position, type NodeProps, type Node } from '@xyflow/react';
import { STATUS_COLORS, typeColor, typeIcon, typeLabel } from './constants';

/** Payload carried by every topology flow node. */
export interface TopologyNodeData {
  nodeId: number;
  label: string;
  nodeType: string;
  color: string;
  status?: string;
  ip?: string;
  vendor?: string;
  model?: string;
  isManual?: boolean;
  [key: string]: unknown;
}

export type TopologyFlowNode = Node<TopologyNodeData, 'topoNode'>;

/**
 * Custom node: icon + label + device type badge. Handles on all sides so
 * connections can be started/ended from any edge of the card.
 */
export const TopologyNodeComponent = memo(function TopologyNodeComponent({
  data,
  selected,
}: NodeProps<TopologyFlowNode>) {
  const status = data.status ?? 'unknown';
  const borderColor = data.color || typeColor(data.nodeType);
  const statusColor = STATUS_COLORS[status] ?? STATUS_COLORS.unknown!;

  return (
    <div
      className={`topo-node${selected ? ' selected' : ''}`}
      style={{
        borderColor,
        boxShadow: selected ? `0 0 0 2px ${borderColor}55` : undefined,
      }}
    >
      <Handle type="target" position={Position.Top} className="topo-handle" />
      <Handle type="source" position={Position.Right} className="topo-handle" />
      <Handle type="target" position={Position.Bottom} className="topo-handle" />
      <Handle type="source" position={Position.Left} className="topo-handle" />

      <div className="topo-node-icon" aria-hidden>
        {typeIcon(data.nodeType)}
      </div>
      <div className="topo-node-main">
        <div className="topo-node-title" title={data.label}>
          {data.label}
        </div>
        <div className="topo-node-sub">
          <span className={`topo-dot dot-${status}`} style={{ background: statusColor }} />
          {typeLabel(data.nodeType)}
          {data.ip ? <span className="topo-node-ip">{data.ip}</span> : null}
        </div>
        {data.model ? <div className="topo-node-model">{data.model}</div> : null}
        {data.isManual ? <div className="topo-node-tag">ручной узел</div> : null}
      </div>
    </div>
  );
});
