ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'RIDER';
ALTER TABLE "User" ADD COLUMN "phone" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Product" ADD COLUMN "advancePercent" INTEGER NOT NULL DEFAULT 100 CHECK ("advancePercent" BETWEEN 1 AND 100),
  ADD COLUMN "leadHours" INTEGER NOT NULL DEFAULT 0 CHECK ("leadHours" >= 0),
  ADD COLUMN "includes" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Order" ADD COLUMN "discountPaise" INTEGER NOT NULL DEFAULT 0 CHECK ("discountPaise" >= 0),
  ADD COLUMN "payNowPaise" INTEGER NOT NULL DEFAULT 0 CHECK ("payNowPaise" >= 0),
  ADD COLUMN "riderId" UUID REFERENCES "User"("id");
UPDATE "Order" SET "payNowPaise" = "totalPaise";
CREATE TABLE "SupportMessage" (
  "id" UUID PRIMARY KEY, "userId" UUID NOT NULL REFERENCES "User"("id"), "sender" TEXT NOT NULL CHECK ("sender" IN ('CUSTOMER', 'BOT', 'AGENT')),
  "text" TEXT NOT NULL, "needsAgent" BOOLEAN NOT NULL DEFAULT FALSE, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "SupportMessage_userId_createdAt_idx" ON "SupportMessage"("userId", "createdAt");
CREATE TABLE "CallLog" (
  "id" UUID PRIMARY KEY, "orderId" UUID NOT NULL REFERENCES "Order"("id"), "byUserId" UUID NOT NULL REFERENCES "User"("id"),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Supabase serves the public schema over its own API. Row Level Security with no policies blocks that;
-- this backend is unaffected because it connects as the owner of the tables.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = current_schema() LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
