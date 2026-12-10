-- Track points are attributed to an order by the time they were RECORDED (courier_assigned_at ..
-- delivered_at / cancelled_at), not by which order happened to be active when a delayed offline batch
-- arrived. This index makes the per-point lookup cheap.
CREATE INDEX IF NOT EXISTS orders_courier_assigned_idx ON orders (courier_id, courier_assigned_at) WHERE courier_assigned_at IS NOT NULL;
