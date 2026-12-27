CREATE TYPE "OwnerType" AS ENUM ('PLATFORM', 'PARTNER');
CREATE TYPE "OrderStatus" AS ENUM ('PAYMENT_PENDING', 'CONFIRMED', 'CANCELLED', 'EXPIRED', 'REFUND_PENDING');
CREATE TYPE "Role" AS ENUM ('CUSTOMER', 'ADMIN');

CREATE TABLE "User" (
  "id" UUID PRIMARY KEY, "authId" TEXT NOT NULL UNIQUE, "email" TEXT NOT NULL,
  "role" "Role" NOT NULL DEFAULT 'CUSTOMER', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE "Store" (
  "id" UUID PRIMARY KEY, "code" TEXT NOT NULL UNIQUE, "name" TEXT NOT NULL,
  "lat" DOUBLE PRECISION NOT NULL, "lng" DOUBLE PRECISION NOT NULL,
  "radiusKm" DOUBLE PRECISION NOT NULL, "prepMinutes" INTEGER NOT NULL);

CREATE TABLE "Category" (
  "id" UUID PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE, "name" TEXT NOT NULL,
  "sort" INTEGER NOT NULL DEFAULT 0, "active" BOOLEAN NOT NULL DEFAULT true);

CREATE TABLE "Product" (
  "id" UUID PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE, "ownerType" "OwnerType" NOT NULL DEFAULT 'PLATFORM',
  "ownerId" TEXT, "categoryId" UUID NOT NULL REFERENCES "Category"("id"), "title" TEXT NOT NULL,
  "description" TEXT NOT NULL, "imageUrl" TEXT NOT NULL, "active" BOOLEAN NOT NULL DEFAULT true,
  "publishedAt" TIMESTAMP(3));
CREATE INDEX "Product_categoryId_idx" ON "Product"("categoryId");

CREATE TABLE "Variant" (
  "id" UUID PRIMARY KEY, "productId" UUID NOT NULL REFERENCES "Product"("id"), "sku" TEXT NOT NULL UNIQUE,
  "name" TEXT NOT NULL, "pricePaise" INTEGER NOT NULL CHECK ("pricePaise" > 0), "stock" INTEGER,
  "reserved" INTEGER NOT NULL DEFAULT 0, "active" BOOLEAN NOT NULL DEFAULT true,
  CHECK ("reserved" >= 0), CHECK ("stock" IS NULL OR "stock" >= "reserved"));
CREATE INDEX "Variant_productId_idx" ON "Variant"("productId");

CREATE TABLE "SlotTemplate" (
  "id" UUID PRIMARY KEY, "storeId" UUID NOT NULL REFERENCES "Store"("id"),
  "startMinute" INTEGER NOT NULL, "endMinute" INTEGER NOT NULL, "capacity" INTEGER NOT NULL CHECK ("capacity" >= 0));
CREATE UNIQUE INDEX "SlotTemplate_storeId_startMinute_key" ON "SlotTemplate"("storeId", "startMinute");

CREATE TABLE "Slot" (
  "id" UUID PRIMARY KEY, "storeId" UUID NOT NULL REFERENCES "Store"("id"), "date" TEXT NOT NULL,
  "startMinute" INTEGER NOT NULL, "endMinute" INTEGER NOT NULL, "capacity" INTEGER NOT NULL,
  "used" INTEGER NOT NULL DEFAULT 0 CHECK ("used" >= 0));
CREATE UNIQUE INDEX "Slot_storeId_date_startMinute_key" ON "Slot"("storeId", "date", "startMinute");

CREATE TABLE "Holiday" (
  "id" UUID PRIMARY KEY, "storeId" UUID NOT NULL REFERENCES "Store"("id"), "date" TEXT NOT NULL);
CREATE UNIQUE INDEX "Holiday_storeId_date_key" ON "Holiday"("storeId", "date");

CREATE TABLE "Setting" ("key" TEXT PRIMARY KEY, "value" INTEGER NOT NULL);

CREATE TABLE "Order" (
  "id" UUID PRIMARY KEY, "userId" UUID NOT NULL REFERENCES "User"("id"), "slotId" UUID NOT NULL REFERENCES "Slot"("id"),
  "status" "OrderStatus" NOT NULL DEFAULT 'PAYMENT_PENDING', "idempotencyKey" TEXT NOT NULL, "requestHash" TEXT NOT NULL,
  "address" TEXT NOT NULL, "lat" DOUBLE PRECISION NOT NULL, "lng" DOUBLE PRECISION NOT NULL,
  "subtotalPaise" INTEGER NOT NULL, "deliveryFeePaise" INTEGER NOT NULL, "platformFeePaise" INTEGER NOT NULL,
  "totalPaise" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "Order_userId_idempotencyKey_key" ON "Order"("userId", "idempotencyKey");
CREATE INDEX "Order_status_expiresAt_idx" ON "Order"("status", "expiresAt");

CREATE TABLE "OrderItem" (
  "id" UUID PRIMARY KEY, "orderId" UUID NOT NULL REFERENCES "Order"("id"), "variantId" UUID NOT NULL REFERENCES "Variant"("id"),
  "title" TEXT NOT NULL, "ownerType" "OwnerType" NOT NULL, "unitPricePaise" INTEGER NOT NULL,
  "quantity" INTEGER NOT NULL CHECK ("quantity" > 0));

CREATE TABLE "Payment" (
  "id" UUID PRIMARY KEY, "orderId" UUID NOT NULL REFERENCES "Order"("id"), "providerRef" TEXT NOT NULL UNIQUE,
  "amountPaise" INTEGER NOT NULL, "refundDue" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE "WebhookEvent" ("id" TEXT PRIMARY KEY, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE "AuditLog" (
  "id" UUID PRIMARY KEY, "actorId" UUID NOT NULL, "action" TEXT NOT NULL, "detail" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TYPE "Fulfilment" AS ENUM ('DELIVERY', 'PICKUP');
ALTER TABLE "Store" ADD COLUMN "address" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Order" ADD COLUMN "fulfilment" "Fulfilment" NOT NULL DEFAULT 'DELIVERY',
  ADD COLUMN "receiverName" TEXT NOT NULL DEFAULT '', ADD COLUMN "receiverPhone" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "cardMessage" TEXT NOT NULL DEFAULT '';
CREATE TABLE "Address" (
  "id" UUID PRIMARY KEY, "userId" UUID NOT NULL REFERENCES "User"("id"), "label" TEXT NOT NULL,
  "receiverName" TEXT NOT NULL, "receiverPhone" TEXT NOT NULL, "line1" TEXT NOT NULL, "street" TEXT NOT NULL,
  "landmark" TEXT NOT NULL DEFAULT '', "pincode" TEXT NOT NULL, "lat" DOUBLE PRECISION NOT NULL, "lng" DOUBLE PRECISION NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "Address_userId_idx" ON "Address"("userId");
CREATE TABLE "Parcel" (
  "id" UUID PRIMARY KEY, "userId" UUID NOT NULL REFERENCES "User"("id"), "idempotencyKey" TEXT NOT NULL,
  "pickupAddressId" UUID NOT NULL, "dropAddressId" UUID NOT NULL, "pickupText" TEXT NOT NULL, "dropText" TEXT NOT NULL,
  "kind" TEXT NOT NULL, "note" TEXT NOT NULL DEFAULT '', "distanceKm" DOUBLE PRECISION NOT NULL,
  "farePaise" INTEGER NOT NULL CHECK ("farePaise" >= 0), "status" TEXT NOT NULL DEFAULT 'REQUESTED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "Parcel_userId_idempotencyKey_key" ON "Parcel"("userId", "idempotencyKey");
