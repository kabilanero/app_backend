import { ConflictException, Controller, Get, NotFoundException, Param, ParseUUIDPipe } from '@nestjs/common';
import { present, include, visible } from './catalogue';
import { Db } from './common';
import type { Prisma } from './generated/client';

@Controller('partners')
export class PartnerController {
  constructor(private db: Db) {}

  @Get()
  async list() {
    const rows = await this.db.partner.findMany({ where: { active: true }, orderBy: [{ type: 'asc' }, { name: 'asc' }] });
    return rows.map(({ portfolio, active: _, ...p }) => p);
  }

  @Get(':id')
  async one(@Param('id', ParseUUIDPipe) id: string) {
    const p = await this.db.partner.findFirst({ where: { id, active: true } });
    if (!p) throw new NotFoundException('This profile is not available.');
    const services = await this.db.product.findMany({ where: { ...visible, ownerType: 'PARTNER', ownerId: id }, include, orderBy: { title: 'asc' } });
    const { portfolio, active: _, ...rest } = p;
    return { ...rest, portfolio: portfolio ? portfolio.split('\n') : [], services: services.map(present) };
  }
}

const busy = (slot: { date: string; startMinute: number }) => ({ status: { in: ['PAYMENT_PENDING', 'CONFIRMED'] as ('PAYMENT_PENDING' | 'CONFIRMED')[] }, slot: { date: slot.date, startMinute: slot.startMinute } });

/** Which of these providers already has a booking at this time. */
export async function partnerBooked(db: Prisma.TransactionClient, partnerId: string, slot: { date: string; startMinute: number }) {
  return (await db.order.count({ where: { ...busy(slot), items: { some: { variant: { product: { ownerType: 'PARTNER', ownerId: partnerId } } } } } })) > 0;
}

/**
 * One provider can do one booking at a time. The provider's row is locked first,
 * so two customers asking for the same time are checked one after the other.
 */
export async function holdPartners(tx: Prisma.TransactionClient, variantIds: string[], slotId: string) {
  const rows = await tx.variant.findMany({ where: { id: { in: variantIds }, product: { ownerType: 'PARTNER' } }, select: { product: { select: { ownerId: true } } } });
  const ids = [...new Set(rows.map((r) => r.product.ownerId!))].sort();
  if (!ids.length) return;
  const slot = await tx.slot.findUniqueOrThrow({ where: { id: slotId } });
  for (const id of ids) {
    await tx.$queryRaw`SELECT id FROM "Partner" WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
    if (await partnerBooked(tx, id, slot)) throw new ConflictException('That artist is already booked at this time. Please pick another.');
  }
}
