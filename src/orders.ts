import { BadRequestException, Body, ConflictException, Controller, Get, Headers, HttpCode, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, Min, ValidateIf, ValidateNested } from 'class-validator';
import { createHash, randomUUID } from 'node:crypto';
import { AuthGuard, CurrentUser, Db, distanceKm, istInstant, setting } from './common';
import { formatAddress } from './places';
import type { Prisma, User } from './generated/client';
import { holdPartners } from './partners';
import { type Kind, lastStage, withStages } from './stages';

class Line {
  @IsUUID() variantId!: string;
  @IsInt() @Min(1) @Max(20) quantity!: number;
}

export class QuoteDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => Line) items!: Line[];
  @IsIn(['DELIVERY', 'PICKUP']) fulfilment!: 'DELIVERY' | 'PICKUP';
}

export class CheckoutDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => Line) items!: Line[];
  @IsUUID() slotId!: string;
  @IsIn(['DELIVERY', 'PICKUP']) fulfilment!: 'DELIVERY' | 'PICKUP';
  /** A saved address of this customer. Needed for delivery. */
  @ValidateIf((o) => o.fulfilment === 'DELIVERY') @IsUUID() addressId?: string;
  @IsOptional() @IsString() @Length(0, 200) cardMessage?: string;
}

class QuoteGroup {
  @IsIn(['DELIVERY', 'PICKUP', 'PARTY']) kind!: Kind;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => Line) items!: Line[];
}
class BagGroup extends QuoteGroup {
  @IsUUID() slotId!: string;
}
export class BagQuoteDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(3) @ValidateNested({ each: true }) @Type(() => QuoteGroup) groups!: QuoteGroup[];
}
/** The ticked part of the bag, split by how each item reaches the customer. Paid once, tracked separately. */
export class BagDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(3) @ValidateNested({ each: true }) @Type(() => BagGroup) groups!: BagGroup[];
  @ValidateIf((o) => o.groups?.some((g: BagGroup) => g.kind !== 'PICKUP')) @IsUUID() addressId?: string;
  @IsOptional() @IsString() @Length(0, 200) cardMessage?: string;
}

type Tx = Prisma.TransactionClient;
type Held = { variantId: string; quantity: number };

/** Items and delivery for one order, before the platform fee and offers. */
async function priceItems(tx: Tx, items: Held[], pickup: boolean) {
  if (new Set(items.map((i) => i.variantId)).size !== items.length) throw new BadRequestException('List each item once.');
  const variants = await tx.variant.findMany({
    where: { id: { in: items.map((i) => i.variantId) }, active: true, product: { active: true, publishedAt: { not: null }, category: { active: true } } },
    include: { product: true },
  });
  if (variants.length !== items.length) throw new ConflictException('An item in your cart is no longer available.');
  if (pickup && variants.some((v) => v.product.advancePercent < 100)) throw new BadRequestException('Party packages are set up at your venue, so they cannot be picked up.');

  let subtotalPaise = 0, goodsPaise = 0, nowPaise = 0, leadHours = 0, parties = 0;
  const lines = items.map((i) => {
    const v = variants.find((x) => x.id === i.variantId)!;
    const amount = v.pricePaise * i.quantity;
    subtotalPaise += amount;
    if (v.product.advancePercent === 100) goodsPaise += amount;
    else parties++;
    nowPaise += Math.ceil((amount * v.product.advancePercent) / 100);
    leadHours = Math.max(leadHours, v.product.leadHours);
    return { variantId: v.id, quantity: i.quantity, unitPricePaise: v.pricePaise, title: `${v.product.title} - ${v.name}`, ownerType: v.product.ownerType };
  });

  const freeAbove = await setting(tx, 'freeDeliveryAbovePaise'); // 0 = offer off
  const deliveryFeePaise = pickup || parties === items.length || (freeAbove > 0 && subtotalPaise >= freeAbove) ? 0 : await setting(tx, 'deliveryFeePaise');
  return { lines, leadHours, parties, subtotalPaise, goodsPaise, nowPaise, deliveryFeePaise };
}

/**
 * The only place prices are worked out. The app shows these numbers and never calculates its own.
 * For several orders paid together, the platform fee and the first-order offer are applied once.
 */
async function price(tx: Tx, userId: string, groups: { items: Held[]; pickup: boolean }[]) {
  const base = [];
  for (const g of groups) base.push(await priceItems(tx, g.items, g.pickup));
  const fee = await setting(tx, 'platformFeePaise');
  const percent = await setting(tx, 'firstOrderPercent');
  const ordered = await tx.order.count({ where: { userId, status: { in: ['PAYMENT_PENDING', 'CONFIRMED', 'REFUND_PENDING'] } } });
  // Offers apply to goods only, not to party packages.
  const goods = base.reduce((a, g) => a + g.goodsPaise, 0);
  let offer = ordered ? 0 : Math.min(Math.floor((goods * percent) / 100), await setting(tx, 'firstOrderCapPaise'));
  return base.map(({ lines, leadHours, parties, subtotalPaise, goodsPaise, nowPaise, deliveryFeePaise }, n) => {
    const platformFeePaise = n === 0 ? fee : 0;
    const discountPaise = Math.min(offer, goodsPaise);
    offer -= discountPaise;
    const extra = deliveryFeePaise + platformFeePaise - discountPaise;
    return { lines, leadHours, parties, amounts: { subtotalPaise, deliveryFeePaise, platformFeePaise, discountPaise, totalPaise: subtotalPaise + extra, payNowPaise: nowPaise + extra } };
  });
}

/** A party group holds only party packages; delivery and pickup groups hold none. */
function checkKinds(groups: { kind: Kind; items: Held[] }[], priced: { parties: number; lines: unknown[] }[]) {
  if (new Set(groups.map((g) => g.kind)).size !== groups.length) throw new BadRequestException('Send one group of each kind.');
  const ids = groups.flatMap((g) => g.items.map((i) => i.variantId));
  if (new Set(ids).size !== ids.length) throw new BadRequestException('List each item once.');
  groups.forEach((g, n) => {
    const p = priced[n]!;
    if (p.parties !== (g.kind === 'PARTY' ? p.lines.length : 0)) throw new BadRequestException('Party packages are booked separately from other items.');
  });
}

/** Where one order goes, and whether its time slot can still be used. */
async function destination(tx: Tx, userId: string, slotId: string, pickup: boolean, addressId: string | undefined) {
  const slot = await tx.slot.findUnique({ where: { id: slotId }, include: { store: { include: { holidays: true } } } });
  if (!slot) throw new BadRequestException('Unknown time slot.');
  const store = slot.store;
  if (store.holidays.some((h) => h.date === slot.date)) throw new ConflictException('The store is closed on that day.');
  if (pickup) return { slot, to: { address: store.address || store.name, lat: store.lat, lng: store.lng, receiverName: '', receiverPhone: '' } };
  const a = await tx.address.findFirst({ where: { id: addressId, userId } });
  if (!a) throw new BadRequestException('Choose a delivery address.');
  if (distanceKm(store.lat, store.lng, a.lat, a.lng) > store.radiusKm) throw new BadRequestException('We do not deliver to this address yet.');
  return { slot, to: { address: formatAddress(a), lat: a.lat, lng: a.lng, receiverName: a.receiverName, receiverPhone: a.receiverPhone } };
}

function assertNotTooSoon(slot: { date: string; startMinute: number; store: { prepMinutes: number } }, leadHours: number) {
  const notice = Math.max(slot.store.prepMinutes, leadHours * 60) * 60_000;
  if (istInstant(slot.date, slot.startMinute).getTime() < Date.now() + notice) throw new ConflictException('That time slot is too soon. Please pick a later one.');
}

/** Each change is one conditional UPDATE, so two buyers can never both get the last item or the last slot. */
async function holdStock(tx: Tx, items: Held[]) {
  for (const i of [...items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
    const n = await tx.$executeRaw`UPDATE "Variant" SET reserved = reserved + ${i.quantity}
      WHERE id = ${i.variantId}::uuid AND active AND (stock IS NULL OR stock - reserved >= ${i.quantity})`;
    if (!n) throw new ConflictException('Sorry, one of the items just sold out.');
  }
}

async function holdSlot(tx: Tx, slotId: string) {
  const n = await tx.$executeRaw`UPDATE "Slot" SET used = used + 1 WHERE id = ${slotId}::uuid AND used < capacity`;
  if (!n) throw new ConflictException('That time slot just filled up. Please pick another.');
}

async function hold(tx: Tx, slotId: string, items: Held[]) {
  await holdStock(tx, items);
  await holdSlot(tx, slotId);
  await holdPartners(tx, items.map((i) => i.variantId), slotId);
}

async function release(tx: Tx, slotId: string, items: Held[]) {
  for (const i of [...items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
    await tx.$executeRaw`UPDATE "Variant" SET reserved = reserved - ${i.quantity} WHERE id = ${i.variantId}::uuid`;
  }
  await tx.$executeRaw`UPDATE "Slot" SET used = used - 1 WHERE id = ${slotId}::uuid`;
}

/** Turns reserved stock into sold stock. */
async function consume(tx: Tx, items: Held[]) {
  for (const i of [...items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
    await tx.$executeRaw`UPDATE "Variant" SET reserved = reserved - ${i.quantity}, stock = stock - ${i.quantity} WHERE id = ${i.variantId}::uuid`;
  }
}

/** Row lock: payment, expiry and cancel for one order happen one at a time. */
async function lockOrder(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.order.findUnique({ where: { id }, include: { items: true, slot: true } });
}

/** One checkout at a time per customer, so a first-order offer cannot be used twice. */
async function lockCustomer(tx: Tx, userId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
}

function bagResult<T extends { kind: Kind; payNowPaise: number; totalPaise: number }>(groupId: string, orders: T[]) {
  return {
    groupId,
    payNowPaise: orders.reduce((a, o) => a + o.payNowPaise, 0),
    totalPaise: orders.reduce((a, o) => a + o.totalPaise, 0),
    orders: orders.map(withStages),
  };
}

@Injectable()
export class OrdersService {
  private log = new Logger('Orders');
  constructor(private db: Db) {}

  async quote(user: User, dto: QuoteDto) {
    const [{ amounts, leadHours }] = (await price(this.db, user.id, [{ items: dto.items, pickup: dto.fulfilment === 'PICKUP' }])) as [Awaited<ReturnType<typeof price>>[number]];
    return { ...amounts, leadHours };
  }

  async quoteBag(user: User, dto: BagQuoteDto) {
    const priced = await price(this.db, user.id, dto.groups.map((g) => ({ items: g.items, pickup: g.kind === 'PICKUP' })));
    checkKinds(dto.groups, priced);
    const groups = priced.map((p, n) => ({ kind: dto.groups[n]!.kind, leadHours: p.leadHours, ...p.amounts }));
    const sum = (k: 'subtotalPaise' | 'deliveryFeePaise' | 'platformFeePaise' | 'discountPaise' | 'totalPaise' | 'payNowPaise') => groups.reduce((a, g) => a + g[k], 0);
    return {
      groups,
      subtotalPaise: sum('subtotalPaise'), deliveryFeePaise: sum('deliveryFeePaise'), platformFeePaise: sum('platformFeePaise'),
      discountPaise: sum('discountPaise'), totalPaise: sum('totalPaise'), payNowPaise: sum('payNowPaise'),
    };
  }

  async checkout(user: User, key: string, dto: CheckoutDto) {
    if (!key || key.length > 100) throw new BadRequestException('Idempotency-Key header is required.');
    const hash = createHash('sha256').update(JSON.stringify([dto.slotId, dto.fulfilment, dto.addressId, dto.cardMessage, dto.items.map((i) => [i.variantId, i.quantity])])).digest('hex');
    const previous = async () => {
      const o = await this.db.order.findUnique({ where: { userId_idempotencyKey: { userId: user.id, idempotencyKey: key } }, include: { items: true, slot: true } });
      if (o && o.requestHash !== hash) throw new ConflictException('This checkout key was already used for a different order.');
      return o && withStages(o);
    };
    const existing = await previous();
    if (existing) return existing;

    try {
      return await this.db.$transaction(async (tx) => {
        await lockCustomer(tx, user.id);
        const pickup = dto.fulfilment === 'PICKUP';
        const { slot, to } = await destination(tx, user.id, dto.slotId, pickup, dto.addressId);
        const [p] = await price(tx, user.id, [{ items: dto.items, pickup }]);
        assertNotTooSoon(slot, p!.leadHours);
        await hold(tx, slot.id, dto.items);
        return withStages(await tx.order.create({
          data: {
            userId: user.id, slotId: slot.id, idempotencyKey: key, requestHash: hash,
            fulfilment: dto.fulfilment, kind: p!.parties ? 'PARTY' : dto.fulfilment, cardMessage: dto.cardMessage ?? '', ...to,
            ...p!.amounts,
            expiresAt: new Date(Date.now() + (await setting(tx, 'holdMinutes')) * 60_000),
            items: { create: p!.lines },
          },
          include: { items: true, slot: true },
        }));
      });
    } catch (e) {
      // Two identical requests raced: the loser rolls back and returns the winner's order.
      const winner = await previous();
      if (winner) return winner;
      throw e;
    }
  }

  /** All the orders are made together or not at all. */
  async checkoutBag(user: User, key: string, dto: BagDto) {
    if (!key || key.length > 100) throw new BadRequestException('Idempotency-Key header is required.');
    const hash = createHash('sha256').update(JSON.stringify([dto.addressId, dto.cardMessage, dto.groups.map((g) => [g.kind, g.slotId, g.items.map((i) => [i.variantId, i.quantity])])])).digest('hex');
    const keys = (['DELIVERY', 'PICKUP', 'PARTY'] as const).map((k) => `${key}#${k}`);
    const previous = async () => {
      const rows = await this.db.order.findMany({ where: { userId: user.id, idempotencyKey: { in: keys } }, include: { items: true, slot: true }, orderBy: { kind: 'asc' } });
      if (!rows.length) return null;
      if (rows[0]!.requestHash !== hash) throw new ConflictException('This checkout key was already used for a different order.');
      return bagResult(rows[0]!.groupId!, rows);
    };
    const existing = await previous();
    if (existing) return existing;

    try {
      return await this.db.$transaction(async (tx) => {
        await lockCustomer(tx, user.id);
        const places = [];
        for (const g of dto.groups) places.push(await destination(tx, user.id, g.slotId, g.kind === 'PICKUP', dto.addressId));
        const priced = await price(tx, user.id, dto.groups.map((g) => ({ items: g.items, pickup: g.kind === 'PICKUP' })));
        checkKinds(dto.groups, priced);
        places.forEach(({ slot }, n) => assertNotTooSoon(slot, priced[n]!.leadHours));
        // Always take stock, then slots, each in id order, so two large bags cannot deadlock.
        await holdStock(tx, dto.groups.flatMap((g) => g.items));
        for (const id of dto.groups.map((g) => g.slotId).sort()) await holdSlot(tx, id);
        for (const g of dto.groups) await holdPartners(tx, g.items.map((i) => i.variantId), g.slotId);

        const groupId = randomUUID();
        const expiresAt = new Date(Date.now() + (await setting(tx, 'holdMinutes')) * 60_000);
        const orders = [];
        for (const [n, g] of dto.groups.entries()) {
          orders.push(await tx.order.create({
            data: {
              userId: user.id, slotId: g.slotId, groupId, kind: g.kind, fulfilment: g.kind === 'PICKUP' ? 'PICKUP' : 'DELIVERY',
              idempotencyKey: `${key}#${g.kind}`, requestHash: hash, cardMessage: dto.cardMessage ?? '', ...places[n]!.to,
              ...priced[n]!.amounts, expiresAt, items: { create: priced[n]!.lines },
            },
            include: { items: true, slot: true },
          }));
        }
        return bagResult(groupId, orders);
      });
    } catch (e) {
      const winner = await previous();
      if (winner) return winner;
      throw e;
    }
  }

  /** The orders of one bag payment that still wait for money. */
  async unpaidInGroup(user: User, groupId: string) {
    const rows = await this.db.order.findMany({ where: { groupId, userId: user.id } });
    if (!rows.length) throw new NotFoundException();
    return rows.filter((o) => o.status === 'PAYMENT_PENDING' || o.status === 'EXPIRED');
  }

  async group(user: User, groupId: string) {
    const rows = await this.db.order.findMany({ where: { groupId, userId: user.id }, include: { items: true, slot: true }, orderBy: { kind: 'asc' } });
    if (!rows.length) throw new NotFoundException();
    return bagResult(groupId, rows);
  }

  /** Moves an order to its next step. `from` guards against two people pressing at once. */
  async advance(id: string, from: number, where: Prisma.OrderWhereInput = {}) {
    const o = await this.db.order.findFirst({ where: { id, ...where } });
    if (!o) throw new NotFoundException();
    if (o.status !== 'CONFIRMED') throw new ConflictException('Only confirmed orders move forward.');
    if (from >= lastStage(o.kind)) throw new ConflictException('This order is already finished.');
    const n = await this.db.order.updateMany({ where: { id, stage: from, status: 'CONFIRMED' }, data: { stage: from + 1 } });
    if (!n.count) throw new ConflictException('The status changed. Refresh and try again.');
    return withStages(await this.db.order.findUniqueOrThrow({ where: { id }, include: { items: true, slot: true } }));
  }

  /** Called only with a payment whose signature was already verified. */
  async recordPayment(eventId: string, orderId: string, providerRef: string, amountPaise: number) {
    return this.db.$transaction(async (tx) => {
      const fresh = await tx.webhookEvent.createMany({ data: [{ id: eventId }], skipDuplicates: true });
      if (!fresh.count) return { duplicate: true };
      const order = await lockOrder(tx, orderId);
      if (!order) throw new NotFoundException();
      if (await tx.payment.findUnique({ where: { providerRef } })) return { duplicate: true };

      let status = order.status;
      let refundDue = false;
      if (amountPaise !== order.payNowPaise) {
        refundDue = true;
      } else if (status === 'PAYMENT_PENDING') {
        // Even if the hold time has passed, the capacity is still ours until the sweeper releases it.
        await consume(tx, order.items);
        status = 'CONFIRMED';
      } else if (status === 'EXPIRED') {
        // Late payment: confirm only if both stock and slot can be taken again.
        const stillOnTime = istInstant(order.slot.date, order.slot.startMinute).getTime() > Date.now();
        await tx.$executeRaw`SAVEPOINT retake`;
        try {
          if (!stillOnTime) throw new ConflictException();
          await hold(tx, order.slotId, order.items);
          await consume(tx, order.items);
          status = 'CONFIRMED';
        } catch (e) {
          if (!(e instanceof ConflictException)) throw e;
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT retake`;
          status = 'REFUND_PENDING';
          refundDue = true;
        }
      } else {
        refundDue = true; // paid twice, or paid after cancelling
      }
      await tx.payment.create({ data: { orderId, providerRef, amountPaise, refundDue } });
      await tx.order.update({ where: { id: orderId }, data: { status } });
      if (refundDue) this.log.warn(`Refund needed for order ${orderId}`);
      return { status, refundDue };
    });
  }

  async expireDue(now = new Date()) {
    const due = await this.db.order.findMany({ where: { status: 'PAYMENT_PENDING', expiresAt: { lt: now } }, select: { id: true }, take: 100 });
    let count = 0;
    for (const { id } of due) {
      await this.db.$transaction(async (tx) => {
        const order = await lockOrder(tx, id);
        if (!order || order.status !== 'PAYMENT_PENDING') return;
        await release(tx, order.slotId, order.items);
        await tx.order.update({ where: { id }, data: { status: 'EXPIRED' } });
        count++;
      });
    }
    return count;
  }

  async cancel(user: User, id: string) {
    return this.db.$transaction(async (tx) => {
      const order = await lockOrder(tx, id);
      if (!order || order.userId !== user.id) throw new NotFoundException();
      if (order.status === 'PAYMENT_PENDING') {
        await release(tx, order.slotId, order.items);
        return tx.order.update({ where: { id }, data: { status: 'CANCELLED' } });
      }
      if (order.status !== 'CONFIRMED') throw new ConflictException('This order cannot be cancelled.');
      if (order.stage > 0) throw new ConflictException('The shop has already started on this order. Please contact us.');
      const notice = (await setting(tx, 'cancelNoticeHours')) * 3_600_000;
      if (istInstant(order.slot.date, order.slot.startMinute).getTime() - Date.now() < notice) throw new ConflictException('It is too close to delivery time to cancel. Please contact us.');
      for (const i of order.items) await tx.$executeRaw`UPDATE "Variant" SET stock = stock + ${i.quantity} WHERE id = ${i.variantId}::uuid`;
      await tx.$executeRaw`UPDATE "Slot" SET used = used - 1 WHERE id = ${order.slotId}::uuid`;
      await tx.payment.updateMany({ where: { orderId: id }, data: { refundDue: true } });
      return tx.order.update({ where: { id }, data: { status: 'REFUND_PENDING' } });
    });
  }

  async list(user: User) {
    const rows = await this.db.order.findMany({ where: { userId: user.id }, include: { items: true, slot: true }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows.map(withStages);
  }

  async one(user: User, id: string) {
    const o = await this.db.order.findFirst({ where: { id, userId: user.id }, include: { items: true, slot: true } });
    if (!o) throw new NotFoundException();
    return withStages(o);
  }
}

@Controller('orders')
@UseGuards(AuthGuard)
export class OrdersController {
  constructor(private orders: OrdersService) {}

  @Post('quote') @HttpCode(200)
  quote(@CurrentUser() user: User, @Body() dto: QuoteDto) {
    return this.orders.quote(user, dto);
  }

  @Post('bag/quote') @HttpCode(200)
  quoteBag(@CurrentUser() user: User, @Body() dto: BagQuoteDto) {
    return this.orders.quoteBag(user, dto);
  }

  @Post('bag')
  checkoutBag(@CurrentUser() user: User, @Headers('idempotency-key') key: string, @Body() dto: BagDto) {
    return this.orders.checkoutBag(user, key, dto);
  }

  @Get('bag/:groupId') group(@CurrentUser() user: User, @Param('groupId', ParseUUIDPipe) groupId: string) {
    return this.orders.group(user, groupId);
  }

  @Post()
  checkout(@CurrentUser() user: User, @Headers('idempotency-key') key: string, @Body() dto: CheckoutDto) {
    return this.orders.checkout(user, key, dto);
  }
  @Get() list(@CurrentUser() user: User) {
    return this.orders.list(user);
  }
  @Get(':id') one(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.one(user, id);
  }
  @Post(':id/cancel') @HttpCode(200)
  cancel(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.cancel(user, id);
  }
}
