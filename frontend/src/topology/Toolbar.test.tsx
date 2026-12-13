import { describe, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { ToastProvider } from '../components/Toast';
import { Toolbar, DEFAULT_FILTERS, type TopologyFilters } from './Toolbar';

/**
 * P4.4: a viewer used to see the write actions rendered with live buttons —
 * clicking them produced a 403/toast instead of the button simply not being
 * there. Auto layouts and import are now hidden for viewers.
 */

function render(canWrite: boolean): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const noop = (): void => {};
  const filters: TopologyFilters = { ...DEFAULT_FILTERS };
  act(() => {
    root.render(
      <ToastProvider>
        <Toolbar
          filters={filters}
          onFilters={noop}
          subnets={[]}
          groups={[]}
          canWrite={canWrite}
          layoutBusy={false}
          discovering={false}
          importing={false}
          hiddenCount={0}
          onShowHidden={noop}
          onLayout={noop}
          onDiscover={noop}
          onExport={noop}
          onImport={noop}
        />
      </ToastProvider>,
    );
  });
  return container;
}

describe('Toolbar permission gating (P4.4)', () => {
  it('hides write actions (auto layouts, import) from viewers', () => {
    const text = render(false).textContent ?? '';
    expect(text).not.toContain('Импорт JSON');
    expect(text).not.toContain('Силовая');
    expect(text).not.toContain('Иерархич.');
    expect(text).not.toContain('Круговая');
    // Read-only surfaces stay: manual rearrangement + exports.
    expect(text).toContain('Ручная');
    expect(text).toContain('PNG');
    expect(text).toContain('GraphML');
  });

  it('keeps write actions for editors (admin/operator)', () => {
    const text = render(true).textContent ?? '';
    expect(text).toContain('Импорт JSON');
    expect(text).toContain('Силовая');
    expect(text).toContain('Иерархич.');
    expect(text).toContain('Круговая');
  });
});
