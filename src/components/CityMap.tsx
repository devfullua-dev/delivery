import type { MouseEvent } from "react";
import { CITY } from "@/lib/geo";

export interface MapMarker {
  lat: number;
  lng: number;
  color: string;
  label?: string;
  size?: number;
  shape?: "circle" | "square" | "pin";
  title?: string;
}

export interface MapProps {
  markers?: MapMarker[];
  zones?: { points: [number, number][]; color: string }[];
  tracks?: { points: { lat: number; lng: number }[]; color: string }[];
  /** Fit to these items instead of the whole city. */
  fit?: boolean;
  height?: number;
  /** Makes the map clickable (client components only): receives the clicked point. */
  onPick?: (p: { lat: number; lng: number }) => void;
}

const W = 640;

// Rough outline of the Dnipro river through Kyiv (lng, lat) — purely decorative orientation aid.
const DNIPRO: [number, number][] = [
  [30.512, 50.52], [30.522, 50.50], [30.536, 50.48], [30.552, 50.465], [30.565, 50.45], [30.57, 50.435], [30.575, 50.42], [30.585, 50.40], [30.6, 50.385],
];

/**
 * Lightweight SVG map (equirectangular projection of the city bounding box). No tiles, no third-party
 * requests: works offline in the courier app and renders on the server for the first paint.
 */
export function CityMap({ markers = [], zones = [], tracks = [], fit = false, height = 380, onPick }: MapProps) {
  let minLat = CITY.minLat, maxLat = CITY.maxLat, minLng = CITY.minLng, maxLng = CITY.maxLng;
  if (fit) {
    const pts: { lat: number; lng: number }[] = [...markers, ...tracks.flatMap((t) => t.points), ...zones.flatMap((z) => z.points.map(([lng, lat]) => ({ lat, lng })))];
    if (pts.length > 0) {
      minLat = Math.min(...pts.map((p) => p.lat));
      maxLat = Math.max(...pts.map((p) => p.lat));
      minLng = Math.min(...pts.map((p) => p.lng));
      maxLng = Math.max(...pts.map((p) => p.lng));
      const padLat = Math.max(0.004, (maxLat - minLat) * 0.15);
      const padLng = Math.max(0.006, (maxLng - minLng) * 0.15);
      minLat -= padLat; maxLat += padLat; minLng -= padLng; maxLng += padLng;
    }
  }
  const k = Math.cos((CITY.lat * Math.PI) / 180);
  const spanX = (maxLng - minLng) * k;
  const spanY = maxLat - minLat;
  const scale = Math.min(W / spanX, height / spanY);
  const offX = (W - spanX * scale) / 2;
  const offY = (height - spanY * scale) / 2;
  const x = (lng: number) => offX + (lng - minLng) * k * scale;
  const y = (lat: number) => offY + (maxLat - lat) * scale;
  const path = (pts: { lat: number; lng: number }[]) => pts.map((p, i) => `${i ? "L" : "M"}${x(p.lng).toFixed(1)},${y(p.lat).toFixed(1)}`).join(" ");

  const pick = onPick
    ? (e: MouseEvent<SVGSVGElement>) => {
        const svg = e.currentTarget;
        const ctm = svg.getScreenCTM();
        if (!ctm) return;
        const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
        onPick({ lat: maxLat - (p.y - offY) / scale, lng: minLng + (p.x - offX) / (k * scale) });
      }
    : undefined;

  return (
    <svg className="map" viewBox={`0 0 ${W} ${height}`} role="img" aria-label="Карта Києва" onClick={pick} style={onPick ? { cursor: "crosshair" } : undefined}>
      <defs>
        <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
          <path d="M 32 0 L 0 0 0 32" fill="none" stroke="currentColor" strokeOpacity="0.06" />
        </pattern>
      </defs>
      <rect width={W} height={height} fill="url(#grid)" />
      <path d={path(DNIPRO.map(([lng, lat]) => ({ lat, lng })))} fill="none" stroke="#6aa6d8" strokeOpacity="0.45" strokeWidth={Math.max(6, scale * 0.006)} strokeLinecap="round" strokeLinejoin="round" />
      {zones.map((z, i) => (
        <polygon key={i} points={z.points.map(([lng, lat]) => `${x(lng).toFixed(1)},${y(lat).toFixed(1)}`).join(" ")} fill={z.color} fillOpacity="0.12" stroke={z.color} strokeOpacity="0.6" strokeDasharray="4 3" />
      ))}
      {tracks.map((t, i) => (t.points.length > 1 ? <path key={i} d={path(t.points)} fill="none" stroke={t.color} strokeWidth="2.5" strokeOpacity="0.85" strokeLinejoin="round" /> : null))}
      {markers.map((m, i) => {
        const cx = x(m.lng), cy = y(m.lat), s = m.size ?? 7;
        return (
          <g key={i}>
            {m.title ? <title>{m.title}</title> : null}
            {m.shape === "square" ? (
              <rect x={cx - s} y={cy - s} width={s * 2} height={s * 2} rx="3" fill={m.color} stroke="#fff" strokeWidth="2" />
            ) : m.shape === "pin" ? (
              <path d={`M${cx},${cy} l-${s},-${s * 1.6} a${s},${s} 0 1,1 ${s * 2},0 z`} fill={m.color} stroke="#fff" strokeWidth="2" />
            ) : (
              <circle cx={cx} cy={cy} r={s} fill={m.color} stroke="#fff" strokeWidth="2" />
            )}
            {m.label ? (
              <text x={cx + s + 4} y={cy + 4} fontSize="11" fontWeight="600" fill="currentColor" paintOrder="stroke" stroke="var(--surface)" strokeWidth="3">
                {m.label}
              </text>
            ) : null}
          </g>
        );
      })}
    </svg>
  );
}
