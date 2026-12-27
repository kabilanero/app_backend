import { Body, Controller, Get, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { IsString, Length } from 'class-validator';
import { AdminGuard, AuthGuard, CurrentUser, Db } from './common';
import type { User } from './generated/client';

class MessageDto {
  @IsString() @Length(1, 500) text!: string;
}

const words: Record<string, string> = {
  PAYMENT_PENDING: 'waiting for payment', CONFIRMED: 'confirmed', CANCELLED: 'cancelled', EXPIRED: 'expired because it was not paid in time', REFUND_PENDING: 'waiting for a refund',
};

/** A simple rule-based helper, not an AI. Anything it cannot answer goes to a person. */
export async function botReply(db: Db, user: User, text: string): Promise<{ text: string; needsAgent: boolean }> {
  const t = text.toLowerCase();
  const say = (reply: string, needsAgent = false) => ({ text: reply, needsAgent });
  const person = () => say('I have passed this to our team. They will reply here.', true);
  if (/\b(human|agent|person|someone|complain|complaint|wrong|damaged|missing)\b/.test(t)) return person();
  if (/refund/.test(t)) return say('If a paid order is cancelled or could not be confirmed, it is marked for refund. Type "agent" to ask our team about yours.');
  if (/cancel/.test(t)) return say('Open the order under My orders and press Cancel order. Cancelling is closed when the delivery time is near.');
  if (/\b(where|status|track|order|late|when)\b/.test(t)) {
    const o = await db.order.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, include: { slot: true } });
    return say(o ? `Your latest order ${o.id.slice(0, 8).toUpperCase()} is ${words[o.status]}. It is booked for ${o.slot.date}.` : 'You have no orders yet.');
  }
  if (/pay|upi|card|cash/.test(t)) return say('Payment is online only. Party packages take an advance now and the balance later.');
  if (/\b(hi|hello|hey)\b/.test(t)) return say('Hello! Ask me about your order, cancelling or refunds, or type "agent".');
  return person();
}

/** Contact details come from the server settings, so they can change without an app update. */
@Controller('support')
export class SupportController {
  constructor(private db: Db) {}

  @Get('contact')
  contact() {
    return { phone: process.env.SUPPORT_PHONE || null, email: process.env.SUPPORT_EMAIL || null };
  }

  @Get('messages') @UseGuards(AuthGuard)
  async messages(@CurrentUser() user: User) {
    const rows = await this.db.supportMessage.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 100 });
    return rows.reverse();
  }

  @Post('messages') @UseGuards(AuthGuard)
  async send(@CurrentUser() user: User, @Body() { text }: MessageDto) {
    await this.db.supportMessage.create({ data: { userId: user.id, sender: 'CUSTOMER', text } });
    // Once a person has been asked for, the bot stays quiet until they answer.
    const last = await this.db.supportMessage.findFirst({ where: { userId: user.id, sender: { not: 'CUSTOMER' } }, orderBy: { createdAt: 'desc' } });
    if (!last?.needsAgent) await this.db.supportMessage.create({ data: { userId: user.id, sender: 'BOT', ...(await botReply(this.db, user, text)), createdAt: new Date(Date.now() + 1) } });
    return this.messages(user);
  }
}

@Controller('admin/support')
@UseGuards(AuthGuard, AdminGuard)
export class SupportAdminController {
  constructor(private db: Db) {}

  /** Customers whose latest reply from us asked for a person. */
  @Get()
  async waiting() {
    const rows = await this.db.supportMessage.findMany({ where: { sender: { not: 'CUSTOMER' } }, orderBy: [{ userId: 'asc' }, { createdAt: 'desc' }], distinct: ['userId'], include: { user: { select: { email: true } } } });
    return rows.filter((r) => r.needsAgent).map((r) => ({ userId: r.userId, email: r.user.email, since: r.createdAt }));
  }

  @Get(':userId')
  thread(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.db.supportMessage.findMany({ where: { userId }, orderBy: { createdAt: 'asc' }, take: 200 });
  }

  @Post(':userId')
  async reply(@Param('userId', ParseUUIDPipe) userId: string, @Body() { text }: MessageDto) {
    await this.db.user.findUniqueOrThrow({ where: { id: userId } });
    return this.db.supportMessage.create({ data: { userId, sender: 'AGENT', text } });
  }
}
