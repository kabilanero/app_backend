import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { IsEmail, IsUUID, Matches } from 'class-validator';
import { AdminGuard, AuthGuard, CurrentUser, Db } from './common';
import type { User } from './generated/client';
import { OrdersService } from './orders';
import { lastStage } from './stages';

export interface CallProvider {
  /** Returns the number the caller should dial to reach `to` without seeing it. */
  connect(from: string, to: string): Promise<{ dial: string; test: boolean }>;
}

/**
 * TEST ONLY: returns a made-up number and connects nobody. For real calls, implement CallProvider with a
 * number-masking company (for example Exotel or Twilio), once your account with them is approved.
 */
@Injectable()
export class SandboxCalls implements CallProvider {
  async connect(_from: string, _to: string) {
    if (process.env.NODE_ENV === 'production') throw new ServiceUnavailableException('Calling is not set up yet. Please use chat.');
    return { dial: '+910000000000', test: true };
  }
}

class RiderDto {
  @IsEmail() email!: string;
  @Matches(/^\+?[0-9]{10,15}$/) phone!: string;
}
class AssignDto {
  @IsUUID() riderId!: string;
}

@Injectable()
export class CallService {
  constructor(private db: Db, private calls: SandboxCalls) {}
  async call(by: User, orderId: string, side: 'customer' | 'rider') {
    const o = await this.db.order.findFirst({ where: { id: orderId, ...(side === 'customer' ? { userId: by.id } : { riderId: by.id }) }, include: { rider: true, user: true } });
    if (!o) throw new NotFoundException();
    if (o.stage >= lastStage(o.kind)) throw new ConflictException('This order is finished. Please use chat.');
    if (o.status !== 'CONFIRMED' || !o.rider) throw new ConflictException('Calling opens once a rider is assigned.');
    const customer = o.receiverPhone || o.user.phone;
    if (!customer || !o.rider.phone) throw new ConflictException('A phone number is missing. Please use chat.');
    const [from, to] = side === 'customer' ? [o.user.phone || customer, o.rider.phone] : [o.rider.phone, customer];
    const result = await this.calls.connect(from, to);
    await this.db.callLog.create({ data: { orderId, byUserId: by.id } });
    return result;
  }
}

@Controller('orders')
@UseGuards(AuthGuard)
export class CustomerCallController {
  constructor(private service: CallService) {}
  @Post(':id/call') @HttpCode(200)
  call(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.call(user, id, 'customer');
  }
}

/** For the delivery partner app. Never returns a phone number. */
@Controller('rider/orders')
@UseGuards(AuthGuard)
export class RiderController {
  constructor(private db: Db, private service: CallService, private orders: OrdersService) {}
  private assertRider(user: User) {
    if (user.role !== 'RIDER') throw new ForbiddenException();
  }
  @Get()
  async list(@CurrentUser() user: User) {
    this.assertRider(user);
    const rows = await this.db.order.findMany({ where: { riderId: user.id, status: 'CONFIRMED', stage: { lt: lastStage('DELIVERY') } }, include: { slot: true, items: true }, orderBy: { createdAt: 'desc' } });
    return rows.map((o) => ({
      id: o.id, stage: o.stage, receiverName: o.receiverName, address: o.address, lat: o.lat, lng: o.lng,
      slot: { date: o.slot.date, startMinute: o.slot.startMinute, endMinute: o.slot.endMinute },
      items: o.items.map((i) => ({ title: i.title, quantity: i.quantity })),
    }));
  }
  /** A delivery partner marks only the pick up and the hand over. The shop does the earlier steps. */
  @Post(':id/next-stage') @HttpCode(200)
  async next(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    this.assertRider(user);
    const o = await this.db.order.findFirst({ where: { id, riderId: user.id, kind: 'DELIVERY' } });
    if (!o) throw new NotFoundException();
    if (o.stage < 1) throw new ConflictException('The shop has not packed this order yet.');
    const { stage, stages } = await this.orders.advance(id, o.stage, { riderId: user.id });
    return { stage, stages };
  }
  @Post(':id/call') @HttpCode(200)
  call(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    this.assertRider(user);
    return this.service.call(user, id, 'rider');
  }
}

@Controller('admin')
@UseGuards(AuthGuard, AdminGuard)
export class RiderAdminController {
  constructor(private db: Db) {}

  /** The person must have signed in once before they can be made a rider. */
  @Post('riders')
  async add(@Body() { email, phone }: RiderDto) {
    const u = await this.db.user.findFirst({ where: { email: email.toLowerCase() } });
    if (!u) throw new NotFoundException('Ask them to sign in once first.');
    if (u.role === 'ADMIN') throw new BadRequestException('Use a separate account for riders.');
    const r = await this.db.user.update({ where: { id: u.id }, data: { role: 'RIDER', phone } });
    return { id: r.id, email: r.email };
  }

  @Patch('orders/:id/rider')
  async assign(@Param('id', ParseUUIDPipe) id: string, @Body() { riderId }: AssignDto) {
    const rider = await this.db.user.findFirst({ where: { id: riderId, role: 'RIDER' } });
    if (!rider) throw new NotFoundException('Rider not found.');
    const n = await this.db.order.updateMany({ where: { id, status: 'CONFIRMED', fulfilment: 'DELIVERY' }, data: { riderId } });
    if (!n.count) throw new ConflictException('Only confirmed delivery orders can be assigned.');
    return { ok: true };
  }
}
