# CLAUDE.md — Delivery

Сервіс доставки їжі: Next.js 16 (App Router) + React 19 + TypeScript (`strict`, без `any`) + PostgreSQL 17 + Redis 7.

## ⛔ Git
- **Ніколи не виконуй `git push`** і не завантажуй код на GitHub/інші remote. Власник репозиторію робить це сам.
- Локальні коміти — дозволені, осмислені, по етапах. Не комітити `.env*` (крім `.env.example`), `node_modules`, `.next`, `dist-scripts`, `data/`.

## Архітектура (коротко)
```
nginx (lb, :8090, random) ─┬─ app1 (Next.js standalone, INSTANCE_ID=app1) ─┐
                           └─ app2 (Next.js standalone, INSTANCE_ID=app2) ─┼─ PostgreSQL (джерело правди)
simulator (20 кур'єрів, HTTP → lb)                                         └─ Redis (pub/sub, кеш, позиції)
migrate (one-shot: міграції + ідемпотентний сід)        shared volume `uploads` (фото доставки)
```
- `src/lib/db.ts` — **єдина** точка доступу до Postgres. Кожен запит: `q.read(name, sql)` (+150 мс) або `q.write(name, sql)` (+250 мс), затримка ДО запиту, лог `evt=storage` з назвою і мс. Транзакції — `db.tx(name, fn)`.
- `src/lib/redis.ts` — Redis лише для швидкості/живих оновлень (`publish/subscribe`, `cached`, `tryRedis`). Ніякі гарантії цілісності не залежать від Redis.
- `src/lib/domain/*` — бізнес-логіка (чисті функції над `Q`): `orders.ts` (стейт-машина, CAS-переходи), `checkout.ts`, `promo.ts`, `payment-gateway.ts` (заглушка провайдера), `refunds.ts` (outbox), `dispatch.ts` (пропозиції кур'єрам), `courier.ts` (офлайн-дії, трек), `workers.ts` (таймери), `access.ts` (ізоляція ролей), `reports.ts`.
- `src/app/api/**` — route handlers; усі приватні відповіді через `src/lib/http.ts` (`Cache-Control: private, no-store`).
- `src/instrumentation.ts` — стартує фонові воркери (таймери 3 хв / 30 с, диспетчер, повернення, звірка платежів) у кожному інстансі; «рівно один раз» забезпечують CAS-оновлення в Postgres.
- `public/sw.js` + `src/components/courier/*` — офлайн-режим кур'єра (Service Worker + IndexedDB-черга).
- `scripts/` — `migrate.ts`, `seed.ts` (+`seed-data.ts`), `setup.ts`, `simulator.ts`, `loadtest.ts`; для Docker бандляться esbuild-ом у `dist-scripts/*.mjs`.

## Команди
| Дія | Команда |
|---|---|
| Усе разом (2 інстанси, lb, БД, Redis, симулятор) | `docker compose up --build` → http://localhost:8090 |
| Без симулятора | `SIMULATOR_ENABLED=false docker compose up` або `docker compose stop simulator` |
| Локальна розробка | `docker compose up -d postgres redis` → `pnpm i && pnpm dev` (predev робить міграції+сід) |
| Міграції / сід | `pnpm db:migrate`, `pnpm db:seed`, `pnpm db:setup` |
| Типи / лінт | `pnpm typecheck`, `pnpm lint` |
| Тести (інтеграційні, потрібні postgres+redis з compose) | `pnpm test` |
| E2E (проти `docker compose up`) | `pnpm e2e` (BASE_URL=http://localhost:8090) |
| Навантаження | `pnpm load` (проти lb, із запущеним симулятором) |
| Симулятор локально | `pnpm simulator` (BASE_URL=http://localhost:3000) |

Порти хоста: lb `8090`, Postgres `5440`, Redis `6390` (змінні `APP_PORT`, `POSTGRES_PORT`, `REDIS_PORT`).

## Правила коду
- Без `any`; `noUncheckedIndexedAccess` увімкнено. Гроші — цілі копійки (`integer`).
- Будь-яка зміна статусу замовлення — тільки через `transition()` в `src/lib/domain/orders.ts` (CAS `WHERE status = ANY(allowed)` + запис в `order_events` тим самим запитом).
- Ідемпотентність — через унікальні ключі в БД (`orders_idem_uq`, `pay_charges.key`, `pay_refunds.key`, `refund_jobs.key`, `courier_actions.id`, `courier_track (courier_id, recorded_at)`), а не через пам'ять процесу чи Redis.
- Нові SQL-міграції — новим файлом `db/migrations/NNN_name.sql` (forward-only).
- Оформлення замовлення: один кошик = одне замовлення (`carts.checkout_order_id` + `FOR UPDATE` рядка кошика + індекс `orders_one_pending_payment_per_customer`). Не обходь це при змінах `checkout.ts` / `cart.ts`.
- Суми від людей (гривні) — тільки через `parseUAH` (`src/lib/money.ts`); в API суми — цілі копійки, режим повернення явний (`refund: full|partial|none`). Невалідна сума = 400, ніколи «повернути все».
- Редиректи за параметром користувача (`?next=`) — тільки через `safeNextPath` (`src/lib/safe-redirect.ts`), і на сервері, і на клієнті.
- Кеш з вимогою свіжості — рахуй вік від часу знімка даних (`generatedAt`), а не від часу запису в кеш, щоб шари кешу не складались.
- Кешуй лише дані, не залежні від часу й клієнта: «відкрито зараз» — через `isOpenAt` (`src/lib/hours.ts`) на кожен запит; ключ кешу не містить координат/ідентифікаторів клієнта (пошук = спільний знімок `catalogSnapshot()` + фільтр у пам'яті). Будь-яка зміна меню/стоп-листа/графіка/зони → `menuChanged()` / `catalogChanged()`.
- Читання з повільного сховища через кеш — тільки `cached()` (single-flight у процесі + `lock:` між інстансами); не обгортай його власним кешем без об'єднання запитів.
- Звіти: межі доби — лише через `periodRange()` / `startOfDay()` (`src/lib/report-period.ts`, зона `APP_TIMEZONE`); набір замовлень — `REPORT_ORDERS_SQL`. Не використовуй `T00:00:00Z` / локальний час сервера.
- Повернення: перевірка ключа ідемпотентності — ДО перевірки ліміту, в одній транзакції з `FOR UPDATE` замовлення; повтор повертає збережений результат.
- Жива карта підтримки: події застосовуй інкрементально (`applyOpsEvents`), повний знімок — лише для невідомих сутностей і з тротлінгом; не роби запит на кожну подію.
- Кур'єр: за замовчуванням реальний GPS; демо-GPS лише як явний opt-in.
- Трек: точка належить замовленню за часом запису (`courier_assigned_at .. delivered_at/cancelled_at`), не за часом отримання.
- Посилання пошуку мають працювати в інших людей: особиста адреса → приблизна `ll` (клітинка ≈300 м, `formatLl` у `src/lib/share-location.ts`), ніколи точна точка чи назва вулиці.
- `pnpm load` перевіряє і скасування/повернення під навантаженням — не прибирай цю частину.
- Офлайн-черга кур'єра: видаляти елемент лише після 2xx; 401/403/409 `COURIER_MISMATCH` — зберігати до явного входу того самого кур'єра. Ніякого тихого входу за id кур'єра.
- Час від пристрою (точки треку і дії кур'єра) — завжди з корекцією годинника, однаково для всього, що порівнюється між собою: точки — `sentAt` пачки, дії — `clockOffsetMs`, виміряний на `GET /api/courier/clock` (не по запиту з фото: його завантаження виглядає як зсув).
- Не викликай `db.read/write` (інше з'єднання пулу) всередині `db.tx` — лише `q`; інакше паралельні транзакції вичерпують пул.
- `safeNextPath` перевіряє і вхід, і **результат** нормалізації URL (`/..//host` → `//host`).
- Відмова платіжного провайдера в поверненні — остаточна (`refund_jobs.status = 'failed'`, подія `refund_failed`, видно оператору); повтор — лише для недоступності провайдера.
- Файли від користувача (фото доставки) пишуться на диск лише після перевірки власника (`mayStoreActionPhoto`).
- Вік у мс як `::int` переповнюється через ~25 днів — порівнюй інтервали в SQL.

## Логування
JSON-рядки (`src/lib/log.ts`), у кожному `instance`. Обов'язкові події:
`storage` (op, query, rows, ms) · `payment.charge|refund` (ms, result) · `order.status` (from, to, reason, actor) ·
`timer.fired` (restaurant_timeout / offer_expired) · `courier.offer` · `courier.action` · `redis.unavailable|recovered` ·
`checkout.joined_cart_order` (другий пристрій приєднався до замовлення кошика) · `cache.load` / `cache.coalesced` (single-flight) · `courier.clock_skew` (корекція часу точок треку).
Не логувати телефони/адреси клієнтів.
