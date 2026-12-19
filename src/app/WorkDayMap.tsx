// Map of one work day (design 0026; D-19). Builds the features, MapView draws them.
// Rule 7: the map shows no file text; the only labels are our own item and text numbers.
import { useMemo } from 'react';
import type { WorkDayDetail } from '../worker/protocol';
import { textLabel } from './dayTexts';
import MapView, { type MapData, type PinPick, type Pos } from './MapView';

interface Props { detail: WorkDayDetail; first: number; scope: string; selected: number | null; onSelect: (seq: number) => void; pick?: PinPick }

const DOT_OFFSET = 0.00008; // degrees (about 9 m): pickup and delivery dots sit around their stop

function build(detail: WorkDayDetail, first: number, selected: number | null): MapData {
  const lines: MapData['lines']['features'] = [];
  const stops: MapData['stops']['features'] = [];
  detail.items.forEach((it, i) => {
    const seq = first + i;
    const id = String(seq);
    const isSel = seq === selected;
    if (it.kind === 'stop') {
      const { lat, lng } = it.position.value;
      stops.push({ type: 'Feature', properties: { id, selected: isSel, home: it.type.value === 'home' }, geometry: { type: 'Point', coordinates: [lng, lat] } });
      it.events.forEach((e, k) => {
        const angle = (k * Math.PI) / 3;
        const p: Pos = [lng + DOT_OFFSET * Math.cos(angle), lat + DOT_OFFSET * Math.sin(angle)];
        stops.push({ type: 'Feature', properties: { id, selected: isSel, dot: e.kind }, geometry: { type: 'Point', coordinates: p } });
      });
      return;
    }
    // D-19: solid is dashcam; Timeline points and straight lines are dashed.
    for (const piece of detail.tracks[seq] ?? []) {
      lines.push({ type: 'Feature', properties: { id, selected: isSel, dashed: piece.source !== 'dashcam' }, geometry: { type: 'LineString', coordinates: piece.points.map(([lat, lng]) => [lng, lat]) } });
    }
  });
  // EVT-08 d, CAN-06 (design 0037): filled for a paired offer, hollow for an information text; the label is our own T<n>.
  detail.texts.forEach((t, k) => {
    if (!t.position) return;
    stops.push({ type: 'Feature', properties: { id: String(t.seq), label: textLabel(k + 1), selected: t.seq === selected, text: t.kind === 'offered' ? 'offered' : 'info' }, geometry: { type: 'Point', coordinates: [t.position.lng, t.position.lat] } });
  });
  if (detail.next) { // the next day's opening stop, greyed, and part of the fit; its label is "next"
    const { lat, lng } = detail.next.position.value;
    stops.push({ type: 'Feature', properties: { id: 'next', selected: false, grey: true }, geometry: { type: 'Point', coordinates: [lng, lat] } });
  }
  return { lines: { type: 'FeatureCollection', features: lines }, stops: { type: 'FeatureCollection', features: stops } };
}

export default function WorkDayMap({ detail, first, scope, selected, onSelect, pick }: Props) {
  const data = useMemo(() => build(detail, first, selected), [detail, first, selected]);
  return <MapView data={data} scope={scope} {...(pick ? { pick } : {})} onSelect={(id) => { const seq = Number(id); if (Number.isInteger(seq)) onSelect(seq); }} />;
}
