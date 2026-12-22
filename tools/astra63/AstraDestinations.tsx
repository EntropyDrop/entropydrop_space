import React from 'react';
import { astraPlan } from '@entropydrop/space-engine/worldgen/astra63/AstraPlan.ts';
import { astraAddress, astraCrossings } from '@entropydrop/space-engine/worldgen/astra63/AstraVisits.ts';

const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const amenities = {
  orchard: 'Farm stand', shelter: 'Picnic shelter', station: 'Charging station',
  weather: 'Weather mast', overlook: 'Viewing deck',
};

/** Standalone map UI. The host owns navigation and save handling. */
export function AstraDestinations({ visit }: { visit: (key: string) => void }) {
  const [site, setSite] = React.useState('meridian');
  const { towns: sites, laybys } = astraPlan(42);
  const [address, setAddress] = React.useState('');
  const town = sites.find(t => t.key === site);
  const lots = town?.lots.slice().sort((a, b) => a.streetNumber - b.streetNumber || a.doorNumber - b.doorNumber);
  return (
    <><div className="settings-row">
      <div className="settings-label-group">
        <label className="settings-label" htmlFor="astra-destination">Astra 63 · Ring tour</label>
        <span className="settings-desc">Visit a plaza, ring crossing, mountain pass or roadside stop. The world reloads at your destination and keeps your local builds.</span>
      </div>
      <div className="settings-control-group">
        <select className="segment-btn" id="astra-destination" value={site}
          onChange={event => { setSite(event.target.value); setAddress(''); }}>
          <optgroup label="Viewpoints">
            <option value="orchard">Orchard · Lake</option>
            <option value="meridian">Meridian · Four corners</option>
            <option value="skyway">Skyway · Suspension bridge</option>
            <option value="pass">High pass · Tunnel</option>
          </optgroup>
          <optgroup label="Ring crossings">
            {astraCrossings(42).map(s => (
              <option key={s.key} value={s.key}>{s.title}</option>
            ))}
          </optgroup>
          {['Valley route', 'Outer route'].map((name, i) => (
            <optgroup label={name} key={name}>
              {sites.slice(i ? 16 : 0, i ? sites.length : 15).map(s => (
                <option key={s.key} value={s.key}>{title(s.key)} · {title(s.art)}</option>
              ))}
            </optgroup>
          ))}
          <optgroup label="Roadside stops">
            {laybys.map(s => (
              <option key={s.id} value={`stop-${s.id + 1}`}>
                {s.id + 1} · {title(s.town.key)} · {amenities[s.kind]}
              </option>
            ))}
          </optgroup>
        </select>
        <button type="button" className="segment-btn active" onClick={() => visit(site)}>Visit</button>
      </div>
    </div>
    {town && lots?.length ? (
      <div className="settings-row">
        <div className="settings-label-group">
          <label className="settings-label" htmlFor="astra-address">{title(town.key)} · Street address</label>
          <span className="settings-desc">Blue plates identify the street. Brass plates count up along each side, with odd and even numbers opposite each other.</span>
        </div>
        <div className="settings-control-group">
          <select className="segment-btn" id="astra-address" value={address}
            onChange={event => setAddress(event.target.value)}>
            <option value="">Street / Door</option>
            {lots.map(l => (
              <option key={l.id} value={astraAddress(l)}>
                {String(l.streetNumber).padStart(2, '0')} / {String(l.doorNumber).padStart(2, '0')} · {title(l.kind)}
              </option>
            ))}
          </select>
          <button type="button" className="segment-btn active" disabled={!address} onClick={() => visit(address)}>Go</button>
        </div>
      </div>
    ) : null}</>
  );
}
