import { Body, ConflictException, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Min, ValidateNested } from 'class-validator';
import { AdminGuard, AuthGuard, CurrentUser, Db } from './common';
import type { User } from './generated/client';
import { OrdersService } from './orders';

class NewVariant {
  @IsString() @Length(2, 60) sku!: string;
  @IsString() @Length(1, 60) name!: string;
  @IsInt() @Min(1) pricePaise!: number;
  @IsOptional() @IsInt() @Min(0) stock?: number;
}
class NewProduct {
  @Matches(/^[a-z0-9-]{2,60}$/) slug!: string;
  @IsUUID() categoryId!: string;
  @IsString() @Length(2, 100) title!: string;
  @IsString() @Length(2, 1000) description!: string;
  @IsString() @Length(2, 500) imageUrl!: string;
  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => NewVariant) variants!: NewVariant[];
}
class VariantPatch {
  @IsOptional() @IsInt() @Min(1) pricePaise?: number;
  @IsOptional() @IsInt() @Min(0) stock?: number;
}
class IntValue {
  @IsInt() @Min(0) value!: number;
}

@Controller('admin')
@UseGuards(AuthGuard, AdminGuard)
export class AdminController {
  constructor(private db: Db, private ordersService: OrdersService) {}

  private audit(user: User, action: string, detail: object) {
    return this.db.auditLog.create({ data: { actorId: user.id, action, detail: JSON.parse(JSON.stringify(detail)) } });
  }

  @Get('categories') categories() {
    return this.db.category.findMany({ orderBy: { sort: 'asc' } });
  }
  @Get('orders') orders() {
    return this.db.order.findMany({ include: { items: true, slot: true, payments: true }, orderBy: { createdAt: 'desc' }, take: 100 });
  }

  /** The shop or party team moves an order one step forward. */
  @Post('orders/:id/next-stage')
  async nextStage(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Body() { value }: IntValue) {
    const order = await this.ordersService.advance(id, value);
    await this.audit(user, 'order.stage', { id, from: value, to: order.stage });
    return order;
  }

  @Post('products')
  async create(@CurrentUser() user: User, @Body() { variants, ...dto }: NewProduct) {
    try {
      const p = await this.db.product.create({ data: { ...dto, publishedAt: new Date(), variants: { create: variants.map((v) => ({ ...v })) } }, include: { variants: true } });
      await this.audit(user, 'product.create', { productId: p.id });
      return p;
    } catch (e: any) {
      if (e?.code === 'P2002') throw new ConflictException('That slug or SKU already exists.');
      if (e?.code === 'P2003') throw new NotFoundException('Category not found.');
      throw e;
    }
  }

  @Patch('variants/:id')
  async variant(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Body() dto: VariantPatch) {
    const before = await this.db.variant.findUnique({ where: { id } });
    if (!before) throw new NotFoundException();
    // Stock may never drop below what customers are holding right now.
    const n = await this.db.variant.updateMany({ where: { id, ...(dto.stock === undefined ? {} : { reserved: { lte: dto.stock } }) }, data: dto });
    if (!n.count) throw new ConflictException('Customers are checking out more than that right now.');
    await this.audit(user, 'variant.update', { id, before: { pricePaise: before.pricePaise, stock: before.stock }, after: dto });
    return this.db.variant.findUnique({ where: { id } });
  }

  @Get('slot-templates') templates() {
    return this.db.slotTemplate.findMany({ orderBy: { startMinute: 'asc' } });
  }

  /** Changes capacity for future bookings; slots already opened are updated too, never below what is booked. */
  @Patch('slot-templates/:id')
  async capacity(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string, @Body() { value }: IntValue) {
    const t = await this.db.slotTemplate.findUnique({ where: { id } });
    if (!t) throw new NotFoundException();
    await this.db.$transaction([
      this.db.slotTemplate.update({ where: { id }, data: { capacity: value } }),
      this.db.$executeRaw`UPDATE "Slot" SET capacity = GREATEST(${value}::int, used) WHERE "storeId" = ${t.storeId}::uuid AND "startMinute" = ${t.startMinute}`,
    ]);
    await this.audit(user, 'slot.capacity', { id, before: t.capacity, after: value });
    return { ok: true };
  }

  @Put('settings/:key')
  async set(@CurrentUser() user: User, @Param('key') key: string, @Body() { value }: IntValue) {
    const before = await this.db.setting.findUnique({ where: { key } });
    if (!before) throw new NotFoundException('Unknown setting.');
    await this.db.setting.update({ where: { key }, data: { value } });
    await this.audit(user, 'setting.update', { key, before: before.value, after: value });
    return { key, value };
  }
}
