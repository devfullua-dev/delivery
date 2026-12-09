import Link from "next/link";

export default function NotFound() {
  return (
    <div className="card stack" style={{ maxWidth: 520 }}>
      <h1>Не знайдено</h1>
      <p className="muted">Сторінки не існує або у вас немає до неї доступу.</p>
      <Link className="btn" href="/">На головну</Link>
    </div>
  );
}
