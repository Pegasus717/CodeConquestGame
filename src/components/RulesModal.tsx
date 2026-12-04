import React from 'react';
import { DEFAULT_CONFIG, upgradeCost } from '../engine/config.ts';

export const RulesModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const cfg = DEFAULT_CONFIG;
  return (
    <div className="cc-modal-backdrop" onClick={onClose}>
      <div className="cc-modal cc-modal-wide" onClick={e => e.stopPropagation()}>
        <div className="cc-modal-head">
          <div>
            <h2>Code Conquest — Official Rules &amp; Mechanics</h2>
            <p className="cc-dim small">Exact Shaastra 2027 C++17 engine rules implemented in the simulator</p>
          </div>
          <button className="cc-btn" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="cc-rules-grid">
          <section className="cc-panel">
            <h3>1. 11-Step Simultaneous Turn Resolution</h3>
            <ol className="cc-ol">
              <li><b>Upgrades</b> — Pay ore at vault (cost <code>100 × 2^level</code>)</li>
              <li><b>Attacks</b> — Adjacent enemies (Manhattan 1), simultaneous damage; drops 50% cargo on death</li>
              <li><b>Moves</b> — Cannot walk onto own alive rovers, impassable rocks, or enemy vaults</li>
              <li><b>Collisions</b> — Multiple rovers targeting same cell bounce back &amp; stay at origin</li>
              <li><b>Portals</b> — Moving onto a portal cell teleports cleanly to its linked exit</li>
              <li><b>Oil</b> — Entering oil marks <code>stuck = 1</code>; must spend next turn clearing stuck flag</li>
              <li><b>Hazards &amp; Coins</b> — Concealed mines deal {cfg.hazard_damage} HP once; coins auto-collected</li>
              <li><b>Scan</b> — Scouts only (radius {cfg.scan_radius} disc); permanently reveals mines to owner</li>
              <li><b>Mine &amp; Transfer</b> — Mine ore crystal on current tile; transfer cargo (ascending ID chain)</li>
              <li><b>Vault Turrets &amp; Deposits</b> — Range {cfg.turret_range} shoots closest enemy (-{cfg.turret_damage} HP); standing on own vault deposits 100%, enemy vault raids <code>min(35, space, 15% enemy bank)</code></li>
              <li><b>Spawns</b> — At vault if clear (not occupied &amp; max {cfg.max_rovers} rovers not reached)</li>
            </ol>
          </section>

          <section className="cc-panel">
            <h3>2. Rover Classes &amp; Base Upgrades</h3>
            <table className="cc-table">
              <thead>
                <tr>
                  <th>Class</th>
                  <th>Cost</th>
                  <th>HP</th>
                  <th>Cargo</th>
                  <th>Mine</th>
                  <th>Atk</th>
                  <th>Vis</th>
                  <th>Sense</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td><b>Standard</b></td>
                  <td>{cfg.spawn_cost}</td>
                  <td>100%</td>
                  <td>100%</td>
                  <td>100%</td>
                  <td>100%</td>
                  <td>+0</td>
                  <td>+0</td>
                </tr>
                <tr>
                  <td><b>Miner</b></td>
                  <td>{cfg.miner_cost}</td>
                  <td>{cfg.miner_hp}%</td>
                  <td>{cfg.miner_cargo}%</td>
                  <td>{cfg.miner_mine}%</td>
                  <td>{cfg.miner_attack}%</td>
                  <td>+{cfg.miner_vision}</td>
                  <td>+{cfg.miner_sense}</td>
                </tr>
                <tr>
                  <td><b>Carrier</b></td>
                  <td>{cfg.carrier_cost}</td>
                  <td>{cfg.carrier_hp}%</td>
                  <td>{cfg.carrier_cargo}%</td>
                  <td>{cfg.carrier_mine}%</td>
                  <td>{cfg.carrier_attack}%</td>
                  <td>+{cfg.carrier_vision}</td>
                  <td>+{cfg.carrier_sense}</td>
                </tr>
                <tr>
                  <td><b>Scout</b></td>
                  <td>{cfg.scout_cost}</td>
                  <td>{cfg.scout_hp}%</td>
                  <td>{cfg.scout_cargo}%</td>
                  <td>{cfg.scout_mine}%</td>
                  <td>{cfg.scout_attack}%</td>
                  <td>+{cfg.scout_vision}</td>
                  <td>+{cfg.scout_sense}</td>
                </tr>
              </tbody>
            </table>

            <div className="cc-dim small" style={{ marginTop: 10 }}>
              Base stats (Level 0): HP <b>{cfg.base_hp}</b> (+{cfg.up_hp}/lvl) · Cargo <b>{cfg.base_cargo}</b> (+
              {cfg.up_cargo}/lvl) · Mine <b>{cfg.base_mine}</b> (+{cfg.up_mine}/lvl) · Atk <b>{cfg.base_attack}</b> (+
              {cfg.up_attack}/lvl) · Vision <b>{cfg.base_vision}</b> (+{cfg.up_vision}/lvl) · Sense <b>{cfg.base_sense}</b>{' '}
              (+{cfg.up_sense}/lvl).
              <br />
              Upgrade costs: Lv1 = {upgradeCost(cfg, 1)}, Lv2 = {upgradeCost(cfg, 2)}, Lv3 = {upgradeCost(cfg, 3)}.
            </div>
          </section>

          <section className="cc-panel">
            <h3>3. Fast Direct Controls &amp; Shortcuts</h3>
            <ul className="cc-ul">
              <li><b>Instant Direct Mode (Default in Solo &amp; vs Bot)</b> — Click any tile (even far across the map!) to immediately march there turn-by-turn. Automatically stops if an opponent rover appears in vision, blocks your path, deals damage, or triggers oil/portal/mine!</li>
              <li><b>Click Adjacent / Nearby Enemy or Attack Button</b> — Executes 1-turn attack immediately (or hunts to range 1 if further away).</li>
              <li><b>Mine 1× (M) / Mine Until Full (G) / Auto-Mine Loop (E)</b> — Mine a crystal in one click, mine until full cargo, or loop between ore &amp; vault.</li>
              <li><b>Plan Turn Mode (Toggle) &amp; 2P Simultaneous</b> — Queue multiple rovers + 1 Vault Spawn + 1 Upgrade before pressing <b>Enter / Space</b>.</li>
              <li><b>WASD / Arrow keys</b> — Immediate step N/W/S/E (or queue direction in Batch/2P mode).</li>
              <li><b>F / X / Q / R / Tab</b> — Attack / Transfer / Scout Scan (radius {cfg.scan_radius}) / Clear / Next Rover.</li>
            </ul>
          </section>
        </div>

        <div className="cc-modal-foot">
          <button className="cc-btn cc-btn-primary" onClick={onClose}>
            Got it
          </button>
        </div>
      </div>
    </div>
  );
};
