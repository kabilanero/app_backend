import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Headers, NotFoundException, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { IsIn, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, Max, Min } from 'class-validator';
import { AuthGuard, CurrentUser, Db, distanceKm, setting } from './common';
import type { User } from './generated/client';

export class AddressDto {
  @IsIn(['Home', 'Work', 'Other']) label!: string;
  @IsString() @Length(2, 60) receiverName!: string;
  @Matches(/^\+?[0-9 ]{10,15}$/, { message: 'Enter a valid phone number.' }) receiverPhone!: string;
  @IsString() @Length(1, 100) line1!: string;
  @IsString() @Length(3, 150) street!: string;
  @IsOptional() @IsString() @Length(0, 100) landmark?: string;
  @Matches(/^[1-9][0-9]{5}$/, { message: 'Enter a 6 digit PIN code.' }) pincode!: string;
  @IsNumber() @Min(-90) @Max(90) lat!: number;
  @IsNumber() @Min(-180) @Max(180) lng!: number;
}

export class ParcelDto {
  @IsUUID() pickupAddressId!: string;
  @IsUUID() dropAddressId!: string;
  @IsIn(['Gift', 'Flowers', 'Cake', 'Papers']) kind!: string;
  @IsOptional() @IsString() @Length(0, 200) note?: string;
}

export const formatAddress = (a: { line1: string; street: string; landmark: string; pincode: string }) =>
  [a.line1, a.street, a.landmark, a.pincode].filter(Boolean).join(', ');

const point = (lat: string, lng: string) => {
  const p = { lat: Number(lat), lng: Number(lng) };
  if (!lat || !lng || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) throw new BadRequestException('lat and lng are required.');
  return p;
};

@Controller('stores')
export class StoresController {
  constructor(private db: Db) {}

  /** Shops near the customer, closest first. */
  @Get('nearby')
  async nearby(@Query('lat') lat: string, @Query('lng') lng: string) {
    const p = point(lat, lng);
    const stores = await this.db.store.findMany();
    return stores
      .map((s) => ({ id: s.id, name: s.name, address: s.address, lat: s.lat, lng: s.lng, prepMinutes: s.prepMinutes, radiusKm: s.radiusKm, distanceKm: Math.round(distanceKm(s.lat, s.lng, p.lat, p.lng) * 10) / 10 }))
      .filter((s) => s.distanceKm <= s.radiusKm)
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }
}

@Controller('addresses')
@UseGuards(AuthGuard)
export class AddressController {
  constructor(private db: Db) {}

  @Get() list(@CurrentUser() user: User) {
    return this.db.address.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 20 });
  }
  @Post() create(@CurrentUser() user: User, @Body() dto: AddressDto) {
    return this.db.address.create({ data: { ...dto, userId: user.id } });
  }
  @Delete(':id') async remove(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    const r = await this.db.address.deleteMany({ where: { id, userId: user.id } });
    if (!r.count) throw new NotFoundException();
    return { deleted: true };
  }
}

@Controller('parcels')
@UseGuards(AuthGuard)
export class ParcelController {
  constructor(private db: Db) {}

  private async price(user: User, dto: ParcelDto) {
    const find = (id: string) => this.db.address.findFirst({ where: { id, userId: user.id } });
    const [from, to] = await Promise.all([find(dto.pickupAddressId), find(dto.dropAddressId)]);
    if (!from || !to || from.id === to.id) throw new BadRequestException('Choose two different addresses.');
    const stores = await this.db.store.findMany();
    const served = (a: { lat: number; lng: number }) => stores.some((s) => distanceKm(s.lat, s.lng, a.lat, a.lng) <= s.radiusKm);
    if (!served(from) || !served(to)) throw new BadRequestException('Pick and drop is not available at one of these addresses.');
    // Straight-line distance, not road distance.
    const km = Math.round(distanceKm(from.lat, from.lng, to.lat, to.lng) * 10) / 10;
    const farePaise = (await setting(this.db, 'parcelBasePaise')) + Math.ceil(km) * (await setting(this.db, 'parcelPerKmPaise'));
    return { from, to, km, farePaise };
  }

  @Post('quote')
  async quote(@CurrentUser() user: User, @Body() dto: ParcelDto) {
    const { km, farePaise } = await this.price(user, dto);
    return { distanceKm: km, farePaise };
  }

  @Post()
  async create(@CurrentUser() user: User, @Headers('idempotency-key') key: string, @Body() dto: ParcelDto) {
    if (!key || key.length > 100) throw new BadRequestException('Idempotency-Key header is required.');
    const { from, to, km, farePaise } = await this.price(user, dto);
    await this.db.parcel.createMany({
      data: [{ userId: user.id, idempotencyKey: key, pickupAddressId: from.id, dropAddressId: to.id, pickupText: formatAddress(from), dropText: formatAddress(to), kind: dto.kind, note: dto.note ?? '', distanceKm: km, farePaise }],
      skipDuplicates: true,
    });
    const saved = await this.db.parcel.findUniqueOrThrow({ where: { userId_idempotencyKey: { userId: user.id, idempotencyKey: key } } });
    if (saved.pickupAddressId !== from.id || saved.dropAddressId !== to.id) throw new ConflictException('This booking key was already used.');
    return saved;
  }

  @Get() list(@CurrentUser() user: User) {
    return this.db.parcel.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take: 50 });
  }
}
