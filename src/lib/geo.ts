export const CITY = { name: "Київ", lat: 50.45, lng: 30.52, minLat: 50.39, maxLat: 50.51, minLng: 30.4, maxLng: 30.65 };

export interface LatLng {
  lat: number;
  lng: number;
}

/** Public landmarks for anonymous visitors choosing a delivery point on "/". */
export const LANDMARKS: { key: string; label: string; lat: number; lng: number }[] = [
  { key: "maidan", label: "Майдан Незалежності", lat: 50.4501, lng: 30.5234 },
  { key: "podil", label: "Контрактова площа (Поділ)", lat: 50.4655, lng: 30.5152 },
  { key: "lukianivka", label: "Лук'янівка", lat: 50.4622, lng: 30.4817 },
  { key: "pechersk", label: "Печерськ", lat: 50.4268, lng: 30.5393 },
  { key: "obolon", label: "Оболонь", lat: 50.5012, lng: 30.4985 },
  { key: "livoberezhna", label: "Лівобережна", lat: 50.4517, lng: 30.5986 },
  { key: "holosiiv", label: "Голосіїв", lat: 50.3975, lng: 30.5089 },
  { key: "shuliavka", label: "Шулявка", lat: 50.4547, lng: 30.4448 },
];

/** Equirectangular distance in metres; accurate enough inside one city. */
export function distanceM(a: LatLng, b: LatLng): number {
  const x = (b.lng - a.lng) * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  const y = b.lat - a.lat;
  return Math.sqrt(x * x + y * y) * 111_320;
}

/** Average city speed used for ETA (≈ 22 km/h incl. traffic and stops). */
export const COURIER_SPEED_MPS = 6;

export function travelSeconds(a: LatLng, b: LatLng): number {
  return distanceM(a, b) / COURIER_SPEED_MPS;
}
