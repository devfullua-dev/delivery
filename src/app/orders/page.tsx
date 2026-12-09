import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { customerOrders } from "@/lib/domain/access";
import { STATUS_LABEL } from "@/lib/domain/status";
import { formatUAH } from "@/lib/money";
import { getViewer } from "@/lib/session";
import { fmtDateTime, statusBadgeClass } from "@/lib/ui";

export const metadata: Metadata = { title: "Мої замовлення", robots: { index: false } };
export const dynamic = "force-dynamic";

export default async function OrdersPage() {
  const viewer = await getViewer();
  if (!viewer || viewer.role !== "customer") redirect("/login");
  const orders = await customerOrders(viewer.id);
  return (
    <div className="stack">
      <h1>Мої замовлення</h1>
      {orders.length === 0 ? <div className="card muted">Замовлень ще немає.</div> : null}
      <div className="card">
        <table>
          <tbody>
            {orders.map((o) => (
              <tr key={o.id}>
                <td><Link href={`/orders/${o.id}`}>№{o.id}</Link></td>
                <td>{o.restaurant_name}</td>
                <td className="muted">{fmtDateTime(o.created_at)}</td>
                <td>{formatUAH(o.total)}</td>
                <td><span className={statusBadgeClass(o.status)}>{STATUS_LABEL[o.status]}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
