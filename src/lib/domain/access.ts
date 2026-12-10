import { refundErrorText } from "./refunds";
import { db } from "../db";
import type { Viewer } from "../session";
import { ACTIVE_COURIER_STATUSES, type OrderStatus } from "./status";

export type ViewerKind = "customer" | "operator" | "restaurant" | "courier";

export interface OrderView {
  viewerKind: ViewerKind;
  id: string;
  status: OrderStatus;
  cancelReason: string | null;
  createdAt: string;
  restaurant: { id: number; name: string; slug: string; address: string; lat: number; lng: number; prepMinutes: number };
  items: { name: string; qty: number; price: number }[];
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  promoCode: string | null;
  paidAmount: number;
  refundRequested: number;
  refundedAmount: number;
  /** Exact destination; null when the viewer may not see it. */
  delivery: { address: string; lat: number; lng: number } | null;
  /** Approximate area (street only) shown to the courier when the exact address is hidden. */
  deliveryArea: string;
  customerPhone: string | null;
  customerName: string | null;
  courier: { id: number; name: string; phone: string | null } | null;
  courierPosition: { lat: number; lng: number; at: string } | null;
  timestamps: { paidAt: string | null; acceptedAt: string | null; readyAt: string | null; pickedUpAt: string | null; deliveredAt: string | null; cancelledAt: string | null; restaurantDeadline: string | null };
  /** Operators only: full audit trail. */
  events: { id: string; at: string; clientAt: string | null; kind: string; from: string | null; to: string | null; actorRole: string; actorId: number | null; reason: string | null; instance: string; details: Record<string, unknown> | null }[] | null;
  track: { lat: number; lng: number; at: string }[] | null;
  photos: string[] | null;
  /** Operators only: refunds the payment provider refused (the amount is free to refund again). */
  refundFailures: { id: string; amount: number; error: string; at: string }[] | null;
}

interface Raw {
  id: string; status: OrderStatus; cancel_reason: string | null; created_at: Date; customer_id: number; courier_id: number | null;
  restaurant_id: number; r_name: string; r_slug: string; r_address: string; r_lat: number; r_lng: number; r_prep: number;
  items: { name: string; qty: number; price: number }[]; subtotal: number; discount: number; delivery_fee: number; total: number;
  promo_code: string | null; paid_amount: number; refund_requested: number; refunded_amount: number;
  delivery_address: string; delivery_lat: number; delivery_lng: number; customer_phone: string; customer_name: string;
  courier_name: string | null; courier_phone: string | null; c_lat: number | null; c_lng: number | null; c_at: Date | null;
  paid_at: Date | null; accepted_at: Date | null; ready_at: Date | null; picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null; restaurant_deadline: Date | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * Role-based view of one order. Returns null when the viewer has no right to see it at all
 * (the API answers 404 so that foreign order ids cannot even be probed).
 * - customer: own orders, everything;
 * - operator: any order, everything + audit trail + track + photos;
 * - restaurant: own restaurant's orders, no customer phone / address;
 * - courier: only the assigned order; customer phone and exact address ONLY while
 *   the order is being delivered (courier_to_restaurant / in_transit); hidden afterwards.
 */
export async function getOrderView(viewer: Viewer, orderId: string): Promise<OrderView | null> {
  if (!/^\d{1,18}$/.test(orderId)) return null;
  const rows = await db.read<Raw>(
    "orders.view",
    `SELECT o.*, o.id::text AS id, r.name AS r_name, r.slug AS r_slug, r.address AS r_address, r.lat AS r_lat, r.lng AS r_lng, r.prep_minutes AS r_prep,
            cu.name AS customer_name, co.name AS courier_name, co.phone AS courier_phone,
            cs.lat AS c_lat, cs.lng AS c_lng, cs.position_at AS c_at,
            COALESCE((SELECT json_agg(json_build_object('name', oi.name, 'qty', oi.qty, 'price', oi.price)) FROM order_items oi WHERE oi.order_id = o.id), '[]') AS items
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id JOIN users cu ON cu.id = o.customer_id
     LEFT JOIN users co ON co.id = o.courier_id LEFT JOIN courier_state cs ON cs.user_id = o.courier_id
     WHERE o.id = $1`,
    [orderId],
  );
  const o = rows[0];
  if (!o) return null;

  let kind: ViewerKind;
  if (viewer.role === "operator") kind = "operator";
  else if (viewer.role === "customer" && o.customer_id === viewer.id) kind = "customer";
  else if (viewer.role === "restaurant" && o.restaurant_id === viewer.restaurantId) kind = "restaurant";
  else if (viewer.role === "courier" && o.courier_id === viewer.id) kind = "courier";
  else return null;

  const courierDelivering = kind === "courier" && ACTIVE_COURIER_STATUSES.includes(o.status);
  const seesCustomer = kind === "customer" || kind === "operator" || courierDelivering;
  const showCourierPos = o.courier_id !== null && ACTIVE_COURIER_STATUSES.includes(o.status) && o.c_lat !== null && o.c_lng !== null && o.c_at !== null;

  const view: OrderView = {
    viewerKind: kind,
    id: o.id,
    status: o.status,
    cancelReason: o.cancel_reason,
    createdAt: o.created_at.toISOString(),
    restaurant: { id: o.restaurant_id, name: o.r_name, slug: o.r_slug, address: o.r_address, lat: o.r_lat, lng: o.r_lng, prepMinutes: o.r_prep },
    items: o.items,
    subtotal: o.subtotal,
    discount: o.discount,
    deliveryFee: o.delivery_fee,
    total: o.total,
    promoCode: kind === "restaurant" || kind === "courier" ? null : o.promo_code,
    paidAmount: o.paid_amount,
    refundRequested: o.refund_requested,
    refundedAmount: o.refunded_amount,
    delivery: seesCustomer ? { address: o.delivery_address, lat: o.delivery_lat, lng: o.delivery_lng } : null,
    deliveryArea: kind === "restaurant" ? "" : o.delivery_address.split(",")[0] ?? "",
    customerPhone: seesCustomer ? o.customer_phone : null,
    customerName: kind === "customer" || kind === "operator" ? o.customer_name : null,
    courier: o.courier_id ? { id: o.courier_id, name: o.courier_name ?? "", phone: kind === "operator" || kind === "customer" ? o.courier_phone : null } : null,
    courierPosition: showCourierPos ? { lat: o.c_lat!, lng: o.c_lng!, at: o.c_at!.toISOString() } : null,
    timestamps: {
      paidAt: iso(o.paid_at), acceptedAt: iso(o.accepted_at), readyAt: iso(o.ready_at), pickedUpAt: iso(o.picked_up_at),
      deliveredAt: iso(o.delivered_at), cancelledAt: iso(o.cancelled_at), restaurantDeadline: iso(o.restaurant_deadline),
    },
    events: null,
    track: null,
    photos: null,
    refundFailures: null,
  };
  if (kind === "operator") {
    const [events, track, photos, failures] = await Promise.all([
      db.read<{ id: string; at: Date; client_at: Date | null; kind: string; from_status: string | null; to_status: string | null; actor_role: string; actor_id: number | null; reason: string | null; instance: string; details: Record<string, unknown> | null }>(
        "order_events.byOrder",
        "SELECT id::text, at, client_at, kind, from_status, to_status, actor_role, actor_id, reason, instance, details FROM order_events WHERE order_id = $1 ORDER BY at, id",
        [orderId],
      ),
      db.read<{ lat: number; lng: number; recorded_at: Date }>("courier_track.byOrder", "SELECT lat, lng, recorded_at FROM courier_track WHERE order_id = $1 ORDER BY recorded_at", [orderId]),
      db.read<{ photo: string }>("courier_actions.photos", "SELECT photo FROM courier_actions WHERE order_id = $1 AND photo IS NOT NULL ORDER BY received_at", [orderId]),
      db.read<{ id: string; amount: number; last_error: string | null; failed_at: Date }>("refund_jobs.failedByOrder", "SELECT id::text, amount, last_error, failed_at FROM refund_jobs WHERE order_id = $1 AND status = 'failed' ORDER BY failed_at", [orderId]),
    ]);
    view.events = events.map((e) => ({ id: e.id, at: e.at.toISOString(), clientAt: iso(e.client_at), kind: e.kind, from: e.from_status, to: e.to_status, actorRole: e.actor_role, actorId: e.actor_id, reason: e.reason, instance: e.instance, details: e.details }));
    view.track = track.map((t) => ({ lat: t.lat, lng: t.lng, at: t.recorded_at.toISOString() }));
    view.photos = photos.map((p) => p.photo);
    view.refundFailures = failures.map((f) => ({ id: f.id, amount: f.amount, error: refundErrorText(f.last_error), at: f.failed_at.toISOString() }));
  } else if (kind === "customer" && o.status === "delivered") {
    const photos = await db.read<{ photo: string }>("courier_actions.photos", "SELECT photo FROM courier_actions WHERE order_id = $1 AND photo IS NOT NULL AND result = 'applied'", [orderId]);
    view.photos = photos.map((p) => p.photo);
  }
  return view;
}

/** Who may download a delivery photo: the order's customer and operators. */
export async function canSeePhoto(viewer: Viewer, photo: string): Promise<boolean> {
  if (viewer.role === "operator") return true;
  const rows = await db.read<{ customer_id: number; courier_id: number }>(
    "courier_actions.photoOwner",
    "SELECT o.customer_id, ca.courier_id FROM courier_actions ca JOIN orders o ON o.id = ca.order_id WHERE ca.photo = $1",
    [photo],
  );
  const r = rows[0];
  if (!r) return false;
  return (viewer.role === "customer" && r.customer_id === viewer.id) || (viewer.role === "courier" && r.courier_id === viewer.id);
}

/** Orders list for the "My orders" page. */
export async function customerOrders(customerId: number) {
  return db.read<{ id: string; status: OrderStatus; created_at: Date; total: number; restaurant_name: string }>(
    "orders.byCustomer",
    `SELECT o.id::text, o.status, o.created_at, o.total, r.name AS restaurant_name
     FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.customer_id = $1 ORDER BY o.id DESC LIMIT 30`,
    [customerId],
  );
}
