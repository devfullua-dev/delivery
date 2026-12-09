import { db } from "../db";
import { badRequest, conflict } from "../errors";
import { CITY } from "../geo";

export interface CustomerAddress {
  id: number;
  label: string;
  street: string;
  lat: number;
  lng: number;
}

export const MAX_ADDRESSES = 10;

export function listAddresses(customerId: number): Promise<CustomerAddress[]> {
  return db.read<CustomerAddress>("customer_addresses.byUser", "SELECT id, label, street, lat, lng FROM customer_addresses WHERE user_id = $1 ORDER BY id", [customerId]);
}

/** Adds a delivery address for the customer. The point must lie inside the city; the limit is enforced in the same statement. */
export async function addAddress(customerId: number, input: { label?: unknown; street?: unknown; lat?: unknown; lng?: unknown }): Promise<CustomerAddress> {
  const label = typeof input.label === "string" ? input.label.trim().slice(0, 30) : "";
  const street = typeof input.street === "string" ? input.street.trim() : "";
  const lat = Number(input.lat), lng = Number(input.lng);
  if (!label) throw badRequest("Вкажіть назву адреси (напр. «Робота»)");
  if (street.length < 3 || street.length > 120) throw badRequest("Вкажіть вулицю і будинок (3–120 символів)");
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < CITY.minLat || lat > CITY.maxLat || lng < CITY.minLng || lng > CITY.maxLng) {
    throw badRequest("Точка доставки має бути в межах Києва — оберіть її на карті");
  }
  const rows = await db.write<CustomerAddress>(
    "customer_addresses.insert",
    `INSERT INTO customer_addresses (user_id, label, street, lat, lng)
     SELECT $1, $2, $3, $4, $5 WHERE (SELECT count(*) FROM customer_addresses WHERE user_id = $1) < $6
     RETURNING id, label, street, lat, lng`,
    [customerId, label, street, lat, lng, MAX_ADDRESSES],
  );
  const row = rows[0];
  if (!row) throw conflict("TOO_MANY_ADDRESSES", `Можна зберегти не більше ${MAX_ADDRESSES} адрес`);
  return row;
}
