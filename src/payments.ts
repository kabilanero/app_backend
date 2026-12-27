import { BadRequestException, Body, Controller, Headers, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, RawBodyRequest, Req, UseGuards } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AuthGuard, CurrentUser } from './common';
import type { User } from './generated/client';
import { OrdersService } from './orders';

export interface PaymentEvent {
  eventId: string;
  orderId: string;
  providerRef: string;
  amountPaise: number;
}

/** A real gateway (for example Cashfree, once approved) implements this same interface. */
export interface PaymentProvider {
  verifyWebhook(rawBody: Buffer, signature: string): PaymentEvent;
}

@Injectable()
export class SandboxProvider implements PaymentProvider {
  private secret() {
    const s = process.env.SANDBOX_WEBHOOK_SECRET;
    if (!s) throw new Error('SANDBOX_WEBHOOK_SECRET is not set.');
    return s;
  }
  sign(body: Buffer | string) {
    return createHmac('sha256', this.secret()).update(body).digest('hex');
  }
  verifyWebhook(raw: Buffer, signature: string): PaymentEvent {
    const expected = Buffer.from(this.sign(raw));
    const got = Buffer.from(signature ?? '');
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) throw new BadRequestException('Bad signature.');
    return JSON.parse(raw.toString());
  }
}

@Controller('payments/sandbox')
export class PaymentsController {
  constructor(private provider: SandboxProvider, private orders: OrdersService) {}

  @Post('webhook') @HttpCode(200)
  webhook(@Req() req: RawBodyRequest<unknown>, @Headers('x-signature') signature: string) {
    this.assertSandbox();
    const e = this.provider.verifyWebhook(req.rawBody ?? Buffer.alloc(0), signature);
    return this.orders.recordPayment(e.eventId, e.orderId, e.providerRef, e.amountPaise);
  }

  /** Test button: pretends the customer paid. Unavailable in production. */
  @Post(':orderId/pay') @HttpCode(200) @UseGuards(AuthGuard)
  async pay(@CurrentUser() user: User, @Param('orderId', ParseUUIDPipe) orderId: string, @Body() _: unknown) {
    this.assertSandbox();
    const order = await this.orders.one(user, orderId);
    const id = randomUUID();
    await this.orders.recordPayment(`evt_${id}`, order.id, `sandbox_${id}`, order.payNowPaise);
    return this.orders.one(user, orderId);
  }

  /** Test button for a bag: one press pays every order in it. A real gateway needs one payment record for the group. */
  @Post('bag/:groupId/pay') @HttpCode(200) @UseGuards(AuthGuard)
  async payBag(@CurrentUser() user: User, @Param('groupId', ParseUUIDPipe) groupId: string) {
    this.assertSandbox();
    for (const order of await this.orders.unpaidInGroup(user, groupId)) {
      const id = randomUUID();
      await this.orders.recordPayment(`evt_${id}`, order.id, `sandbox_${id}`, order.payNowPaise);
    }
    return this.orders.group(user, groupId);
  }

  /** Test button: moves your own order to its next status, as the shop or delivery partner would. */
  @Post(':orderId/next-stage') @HttpCode(200) @UseGuards(AuthGuard)
  async next(@CurrentUser() user: User, @Param('orderId', ParseUUIDPipe) orderId: string) {
    this.assertSandbox();
    const order = await this.orders.one(user, orderId);
    return this.orders.advance(order.id, order.stage, { userId: user.id });
  }

  private assertSandbox() {
    if (process.env.NODE_ENV === 'production') throw new NotFoundException();
  }
}
