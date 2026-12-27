import { BadRequestException, Controller, Delete, Get, NotFoundException, Param, ParseUUIDPipe, Put, Query, UseGuards } from '@nestjs/common';
import { AuthGuard, CurrentUser, Db, distanceKm, istDate, istInstant, setting } from './common';
import type { User } from './generated/client';
import { partnerBooked } from './partners';

export const visible = { active: true, publishedAt: { not: null }, category: { active: true } } as const;

export const present = (p: any) => ({
  id: p.id,
  slug: p.slug,
  title: p.title,
  description: p.description,
  imageUrl: p.imageUrl,
  category: p.category.slug,
  partnerId: p.ownerType === 'PARTNER' ? p.ownerId : null,
  advancePercent: p.advancePercent,
  leadHours: p.leadHours,
  includes: p.includes ? p.includes.split('\n') : [],
  variants: p.variants.map((v: any) => ({ id: v.id, name: v.name, pricePaise: v.pricePaise, inStock: v.stock === null || v.stock - v.reserved > 0 })),
});

export const include = { category: true, variants: { where: { active: true }, orderBy: { pricePaise: 'asc' as const } } };

@Controller()
export class CatalogueController {
  constructor(private db: Db) {}

  @Get('categories')
  categories() {
    return this.db.category.findMany({ where: { active: true }, orderBy: { sort: 'asc' }, select: { slug: true, name: true } });
  }

  @Get('products')
  async products(@Query('category') category?: string, @Query('q') q?: string) {
    const rows = await this.db.product.findMany({
      where: {
        ...visible,
        ...(category ? { category: { slug: String(category), active: true } } : {}),
        ...(q ? { title: { contains: String(q), mode: 'insensitive' } } : {}),
      },
      include,
      orderBy: { title: 'asc' },
      take: 100,
    });
    return rows.map(present);
  }

  @Get('products/:id')
  async product(@Param('id', ParseUUIDPipe) id: string) {
    const row = await this.db.product.findFirst({ where: { id, ...visible }, include });
    if (!row) throw new NotFoundException('This item is not available.');
    return present(row);
  }

  /** Offers that are switched on right now, in words for the home screen. */
  @Get('offers')
  async offers() {
    const [percent, cap, above] = await Promise.all(['firstOrderPercent', 'firstOrderCapPaise', 'freeDeliveryAbovePaise'].map((k) => setting(this.db, k)));
    return [
      ...(percent && cap ? [{ id: 'first', title: `${percent}% off`, detail: `First order, up to ₹${cap! / 100}` }] : []),
      ...(above ? [{ id: 'delivery', title: 'Free delivery', detail: `Above ₹${above / 100}` }] : []),
    ];
  }

  @Get('availability/slots')
  async slots(@Query('lat') lat: string, @Query('lng') lng: string, @Query('date') date: string, @Query('storeId') storeId?: string, @Query('leadHours') leadHours?: string, @Query('partners') partners?: string) {
    const [la, ln] = [Number(lat), Number(lng)];
    if (!lat || !lng || !Number.isFinite(la) || !Number.isFinite(ln)) throw new BadRequestException('lat and lng are required.');
    const day = Date.parse(`${date}T00:00:00Z`);
    const ahead = (day - Date.parse(`${istDate()}T00:00:00Z`)) / 86_400_000;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !Number.isInteger(ahead) || ahead < 0 || ahead > 13) throw new BadRequestException('Pick a date within the next 14 days.');

    const stores = await this.db.store.findMany({ include: { templates: true, holidays: { where: { date } } } });
    const store = stores.map((s) => ({ s, km: distanceKm(s.lat, s.lng, la, ln) })).filter((x) => x.km <= x.s.radiusKm && (!storeId || x.s.id === storeId)).sort((a, b) => a.km - b.km)[0]?.s;
    if (!store) return { serviceable: false, slots: [] };
    if (store.holidays.length) return { serviceable: true, closed: true, slots: [] };

    await this.db.slot.createMany({
      data: store.templates.map((t) => ({ storeId: store.id, date, startMinute: t.startMinute, endMinute: t.endMinute, capacity: t.capacity })),
      skipDuplicates: true,
    });
    const earliest = Date.now() + Math.max(store.prepMinutes, (Number(leadHours) || 0) * 60) * 60_000;
    const rows = await this.db.slot.findMany({ where: { storeId: store.id, date }, orderBy: { startMinute: 'asc' } });
    // Times when a chosen artist is already booked are shown as taken.
    const taken = new Set<string>();
    for (const id of String(partners ?? '').split(',').filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 5)) {
      for (const s of rows) if (await partnerBooked(this.db, id, s)) taken.add(s.id);
    }
    return {
      serviceable: true,
      deliveryFeePaise: await setting(this.db, 'deliveryFeePaise'),
      platformFeePaise: await setting(this.db, 'platformFeePaise'),
      slots: rows.map((s) => ({
        id: s.id,
        startMinute: s.startMinute,
        endMinute: s.endMinute,
        left: taken.has(s.id) ? 0 : Math.max(0, s.capacity - s.used),
        available: !taken.has(s.id) && s.used < s.capacity && istInstant(date, s.startMinute).getTime() >= earliest,
      })),
    };
  }
}

/** Products the customer has liked. */
@Controller('favourites')
@UseGuards(AuthGuard)
export class FavouriteController {
  constructor(private db: Db) {}

  @Get()
  async list(@CurrentUser() user: User) {
    const rows = await this.db.favourite.findMany({ where: { userId: user.id, product: visible }, include: { product: { include } }, orderBy: { createdAt: 'desc' } });
    return rows.map((f) => present(f.product));
  }

  @Put(':productId')
  async add(@CurrentUser() user: User, @Param('productId', ParseUUIDPipe) productId: string) {
    if (!(await this.db.product.findFirst({ where: { id: productId, ...visible } }))) throw new NotFoundException('This item is not available.');
    await this.db.favourite.createMany({ data: [{ userId: user.id, productId }], skipDuplicates: true });
    return { ok: true };
  }

  @Delete(':productId')
  async remove(@CurrentUser() user: User, @Param('productId', ParseUUIDPipe) productId: string) {
    await this.db.favourite.deleteMany({ where: { userId: user.id, productId } });
    return { ok: true };
  }
}
