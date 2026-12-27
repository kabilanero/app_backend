-- Creators and service providers. Their services are ordinary products (ownerType PARTNER, ownerId = Partner.id).
CREATE TABLE "Partner" (
  "id" UUID NOT NULL,
  "slug" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "about" TEXT NOT NULL DEFAULT '',
  "area" TEXT NOT NULL DEFAULT '',
  "imageUrl" TEXT NOT NULL,
  "portfolio" TEXT NOT NULL DEFAULT '',
  "active" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "Partner_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Partner_slug_key" ON "Partner"("slug");

-- Same protection as every other table: Supabase's public Data API gets no access.
ALTER TABLE "Partner" ENABLE ROW LEVEL SECURITY;
