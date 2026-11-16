import { useEffect, useRef } from 'react';

export interface ContextMenuState {
  x: number;
  y: number;
  nodeId: number;
  label: string;
  nodeType: string;
}

interface Props {
  state: ContextMenuState;
  groups: Array<{ id: number; name: string; nodeIds: number[] }>;
  canWrite: boolean;
  onClose: () => void;
  onRename: (label: string) => void;
  onChangeType: (nodeType: string) => void;
  onDelete: () => void;
  onAssignGroup: (groupId: number) => void;
  onUnassignGroup: (groupId: number) => void;
}

/** Right-click popup for a node: rename, retype, group membership, delete. */
export function ContextMenu({
  state,
  groups,
  canWrite,
  onClose,
  onRename,
  onChangeType,
  onDelete,
  onAssignGroup,
  onUnassignGroup,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [onClose]);

  const memberGroups = groups.filter((g) => g.nodeIds.includes(state.nodeId));

  return (
    <div
      ref={ref}
      className="topo-context"
      style={{ left: state.x, top: state.y }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="topo-context-title">{state.label}</div>
      <button
        className="topo-context-item"
        onClick={() => {
          const next = window.prompt('Новое имя узла', state.label);
          if (next && next.trim()) onRename(next.trim());
          onClose();
        }}
      >
        ✏️ Переименовать
      </button>
      <button
        className="topo-context-item"
        onClick={() => {
          const next = window.prompt('Новый тип (router, switch, firewall, server, nas, workstation, laptop, smartphone, printer, ap, iot, camera, vm)', state.nodeType);
          if (next && next.trim()) onChangeType(next.trim().toLowerCase());
          onClose();
        }}
      >
        🏷️ Сменить тип
      </button>
      {canWrite && (
        <>
          <div className="topo-context-sep" />
          <div className="topo-context-sub">Группы</div>
          {memberGroups.length > 0 && (
            <>
              {memberGroups.map((g) => (
                <button key={g.id} className="topo-context-item" onClick={() => { onUnassignGroup(g.id); onClose(); }}>
                  − {g.name}
                </button>
              ))}
              <div className="topo-context-sep" />
            </>
          )}
          {groups
            .filter((g) => !g.nodeIds.includes(state.nodeId))
            .map((g) => (
              <button key={g.id} className="topo-context-item" onClick={() => { onAssignGroup(g.id); onClose(); }}>
                + {g.name}
              </button>
            ))}
          <div className="topo-context-sep" />
          <button className="topo-context-item danger" onClick={() => { onDelete(); onClose(); }}>
            🗑️ Удалить узел
          </button>
        </>
      )}
    </div>
  );
}
