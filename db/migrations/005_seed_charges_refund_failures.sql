-- 1) Historical (seeded) orders were "paid" without a charge at the payment provider, so any refund
--    on them was rejected and retried forever. Give every seeded paid order the charge (and, for the
--    cancelled ones, the refund) it would have had. Fresh installs get the same rows from the seed;
--    this backfills databases seeded before. Only orders created by the seed are touched.
INSERT INTO pay_charges (key, order_id, amount, status, refunded, created_at, completed_at)
SELECT 'order:' || o.id, o.id, o.paid_amount, 'succeeded', LEAST(o.refunded_amount, o.paid_amount), o.created_at, o.created_at
FROM orders o
WHERE o.paid_amount > 0
  AND EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.instance = 'seed')
  AND NOT EXISTS (SELECT 1 FROM pay_charges c WHERE c.key = 'order:' || o.id);

INSERT INTO pay_refunds (key, charge_key, amount, status, created_at)
SELECT 'seed-refund:' || o.id, 'order:' || o.id, LEAST(o.refunded_amount, o.paid_amount), 'succeeded', o.updated_at
FROM orders o
WHERE o.refunded_amount > 0
  AND EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.instance = 'seed')
  AND NOT EXISTS (SELECT 1 FROM pay_refunds r WHERE r.charge_key = 'order:' || o.id);

-- 2) A refund the provider rejects is final: the job becomes 'failed' (the reservation is released and
--    the operator sees why), instead of being retried every 10 minutes in silence.
ALTER TABLE refund_jobs DROP CONSTRAINT IF EXISTS refund_jobs_status_check;
ALTER TABLE refund_jobs ADD CONSTRAINT refund_jobs_status_check CHECK (status IN ('pending', 'done', 'failed'));
ALTER TABLE refund_jobs ADD COLUMN IF NOT EXISTS failed_at timestamptz;

-- Jobs stuck on the old "rejected, retry in 10 min" path: retry now (most succeed after the backfill).
UPDATE refund_jobs SET next_attempt_at = now() WHERE status = 'pending' AND last_error IS NOT NULL;
