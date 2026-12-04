import React from 'react';
import { ARENA_SCENARIOS, type ArenaScenarioId } from '../arena/scenarios.ts';

export type ArenaClearedMap = Partial<Record<ArenaScenarioId, { bestTurns: number }>>;

interface Props {
  cleared: ArenaClearedMap;
  activeId?: ArenaScenarioId | null;
  onSelectScenario: (id: ArenaScenarioId) => void;
  onClose: () => void;
}

export const ArenaModal: React.FC<Props> = ({ cleared, activeId, onSelectScenario, onClose }) => {
  return (
    <div className="cc-modal-backdrop" onClick={onClose}>
      <div className="cc-modal cc-modal-wide" onClick={e => e.stopPropagation()}>
        <div className="cc-modal-head">
          <div>
            <h2>Interactive Training Arena</h2>
            <p className="cc-dim small">
              Master every Code Conquest mechanic through bite-sized combat, logistics, stealth, and siege scenarios
            </p>
          </div>
          <button className="cc-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="cc-arena-grid">
          {ARENA_SCENARIOS.map(sc => {
            const record = cleared[sc.id];
            const isActive = activeId === sc.id;
            return (
              <button
                key={sc.id}
                className={`cc-arena-card ${isActive ? 'on' : ''}`}
                onClick={() => onSelectScenario(sc.id)}
              >
                <div className="cc-arena-card-top">
                  <span className="cc-pill">#{sc.order} · {sc.mechanicTag}</span>
                  {record ? (
                    <span className="cc-seat-pill cc-seat-ok">✓ Cleared ({record.bestTurns}t)</span>
                  ) : (
                    <span className="cc-dim small">{sc.maxTurns}t cap</span>
                  )}
                </div>
                <strong>{sc.title}</strong>
                <span className="cc-dim small">{sc.subtitle}</span>
                <p className="cc-arena-obj">{sc.objective}</p>
              </button>
            );
          })}
        </div>

        <div className="cc-modal-foot">
          <button className="cc-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
