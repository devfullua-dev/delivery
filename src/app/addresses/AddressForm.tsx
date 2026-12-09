"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CityMap } from "@/components/CityMap";
import { api, ApiRequestError } from "@/lib/client";
import type { CustomerAddress } from "@/lib/domain/addresses";
import { LANDMARKS } from "@/lib/geo";

interface Props {
  addresses: CustomerAddress[];
  back: "home" | "checkout";
  zone: { name: string; points: [number, number][]; color: string } | null;
}

export function AddressForm({ addresses, back, zone }: Props) {
  const router = useRouter();
  const [point, setPoint] = useState<{ lat: number; lng: number } | null>(null);
  const [label, setLabel] = useState("Робота");
  const [street, setStreet] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const backHref = (id?: number) => (back === "checkout" ? `/checkout${id ? `?address=${id}` : ""}` : `/${id ? `?at=addr-${id}` : ""}`);

  async function save() {
    if (!point) return setError("Клацніть на карті, куди привезти замовлення");
    setSaving(true);
    setError(null);
    try {
      const a = await api<CustomerAddress>("/api/addresses", { method: "POST", json: { label, street, lat: point.lat, lng: point.lng } });
      router.push(backHref(a.id));
      router.refresh();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.error.message : "Не вдалося зберегти адресу");
      setSaving(false);
    }
  }

  return (
    <div className="split">
      <div className="card stack">
        <h2 style={{ margin: 0 }}>Нова адреса</h2>
        <p className="small muted" style={{ margin: 0 }}>
          Клацніть на карті точку доставки{zone ? <> — пунктиром показана зона доставки «{zone.name}»</> : null}, або оберіть район нижче.
        </p>
        <CityMap
          height={360}
          onPick={setPoint}
          zones={zone ? [{ points: zone.points, color: zone.color }] : []}
          markers={[
            ...addresses.map((a) => ({ lat: a.lat, lng: a.lng, color: "#8a8378", size: 5, title: `${a.label}: ${a.street}` })),
            ...(point ? [{ lat: point.lat, lng: point.lng, color: "#f26b3a", size: 9, shape: "pin" as const, label: "Сюди" }] : []),
          ]}
        />
        <div className="row small">
          {LANDMARKS.map((l) => (
            <button key={l.key} type="button" className="btn btn-sm" onClick={() => { setPoint({ lat: l.lat, lng: l.lng }); if (!street) setStreet(l.label); }}>
              {l.label}
            </button>
          ))}
        </div>
        <label>
          Назва
          <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={30} placeholder="Дім, Робота, Батьки…" data-testid="address-label" />
        </label>
        <label>
          Вулиця, будинок, квартира
          <input value={street} onChange={(e) => setStreet(e.target.value)} maxLength={120} placeholder="вул. Хрещатик, 22, оф. 5" data-testid="address-street" />
        </label>
        {error ? <div className="alert alert-danger small">{error}</div> : null}
        <div className="row">
          <button className="btn btn-primary" disabled={saving || !point || street.trim().length < 3} onClick={save} data-testid="address-save">
            {saving ? "Зберігаю…" : "Зберегти й обрати"}
          </button>
          <Link href={backHref()} className="btn">Скасувати</Link>
        </div>
      </div>
      <div className="card stack">
        <h2 style={{ margin: 0 }}>Мої адреси</h2>
        {addresses.map((a) => (
          <Link key={a.id} href={backHref(a.id)} className="row between">
            <span><b>{a.label}</b>: {a.street}</span>
            <span className="small">Обрати →</span>
          </Link>
        ))}
      </div>
    </div>
  );
}
