-- Customers can now add their own delivery addresses: give customer_addresses.id a sequence.
-- Seed (ids < 1000) and load-test (20 000+) rows keep their explicit ids; new rows start far above them.
CREATE SEQUENCE IF NOT EXISTS customer_addresses_id_seq START WITH 1000000 OWNED BY customer_addresses.id;
SELECT setval('customer_addresses_id_seq', GREATEST(1000000, (SELECT COALESCE(max(id), 0) + 1 FROM customer_addresses)), false);
ALTER TABLE customer_addresses ALTER COLUMN id SET DEFAULT nextval('customer_addresses_id_seq');
