-- One cart = one order, even when "Pay" is pressed on two devices (each with its own idempotency key).
-- carts.checkout_order_id: the order created from the current cart contents. Checkout locks the cart row
-- (SELECT ... FOR UPDATE) and a second checkout of the same cart joins that order instead of creating one.
-- Any cart change resets it; a failed payment makes the cart payable again.
ALTER TABLE carts ADD COLUMN IF NOT EXISTS checkout_order_id bigint REFERENCES orders (id);

-- Safety net at the storage level: a customer never has two orders waiting for payment at once.
-- (Unpaid orders live ~2 s; stale ones are resolved by the reconcile worker within 20 s.)
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_pending_payment_per_customer ON orders (customer_id) WHERE status = 'pending_payment';
