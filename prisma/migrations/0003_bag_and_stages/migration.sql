-- Liked products, one payment split into several orders, and a status track per kind of order.
CREATE TYPE "OrderKind" AS ENUM ('DELIVERY', 'PICKUP', 'PARTY');

ALTER TABLE "Order"
  ADD COLUMN "groupId" UUID,
  ADD COLUMN "kind" "OrderKind" NOT NULL DEFAULT 'DELIVERY',
  ADD COLUMN "stage" INTEGER NOT NULL DEFAULT 0;

UPDATE "Order" SET "kind" = 'PICKUP' WHERE "fulfilment" = 'PICKUP';
UPDATE "Order" SET "kind" = 'PARTY' WHERE "id" IN (
  SELECT i."orderId" FROM "OrderItem" i
  JOIN "Variant" v ON v."id" = i."variantId"
  JOIN "Product" p ON p."id" = v."productId"
  WHERE p."advancePercent" < 100);

CREATE INDEX "Order_groupId_idx" ON "Order"("groupId");

CREATE TABLE "Favourite" (
  "userId" UUID NOT NULL,
  "productId" UUID NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Favourite_pkey" PRIMARY KEY ("userId", "productId"),
  CONSTRAINT "Favourite_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Favourite_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- Same protection as every other table: Supabase's public Data API gets no access.
ALTER TABLE "Favourite" ENABLE ROW LEVEL SECURITY;
