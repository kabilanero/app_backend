import 'dotenv/config';
import { CanActivate, ExecutionContext, ForbiddenException, Global, Injectable, Module, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { PrismaClient, type User } from './generated/client';

@Injectable()
export class Db extends PrismaClient {
  constructor() {
    super({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}

const IST_MS = 330 * 60_000;
export const istDate = (d = new Date()) => new Date(d.getTime() + IST_MS).toISOString().slice(0, 10);
/** The instant at which minute `minute` of the India-time day `date` happens. */
export const istInstant = (date: string, minute: number) => new Date(Date.parse(`${date}T00:00:00Z`) + minute * 60_000 - IST_MS);

export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number) {
  const r = (x: number) => (x * Math.PI) / 180;
  const h = Math.sin(r(bLat - aLat) / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(r(bLng - aLng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export async function setting(db: Pick<Db, 'setting'>, key: string): Promise<number> {
  const row = await db.setting.findUnique({ where: { key } });
  if (!row) throw new Error(`Missing setting "${key}". Run the seed script.`);
  return row.value;
}

/** Dev sign-in ("Bearer dev:<email>") works only when AUTH_MODE=dev and never in production. */
@Injectable()
export class AuthGuard implements CanActivate {
  private jwks = process.env.SUPABASE_URL ? createRemoteJWKSet(new URL(`${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`)) : null;
  constructor(private db: Db) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const token: string = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    let authId: string;
    let email: string;
    if (token.startsWith('dev:') && process.env.AUTH_MODE === 'dev' && process.env.NODE_ENV !== 'production') {
      email = token.slice(4).toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email)) throw new UnauthorizedException();
      authId = `dev:${email}`;
    } else {
      if (!this.jwks || !token) throw new UnauthorizedException();
      try {
        const { payload } = await jwtVerify(token, this.jwks, { issuer: `${process.env.SUPABASE_URL}/auth/v1`, audience: 'authenticated' });
        authId = String(payload.sub);
        email = String(payload.email ?? '').toLowerCase();
      } catch {
        throw new UnauthorizedException('Please sign in again.');
      }
    }
    const admins = (process.env.ADMIN_EMAILS ?? '').toLowerCase().split(',').filter(Boolean);
    // Insert-if-missing, then read: two first-time requests at once must not collide.
    await this.db.user.createMany({ data: [{ authId, email, role: admins.includes(email) ? 'ADMIN' : 'CUSTOMER' }], skipDuplicates: true });
    req.user = await this.db.user.findUniqueOrThrow({ where: { authId } });
    return true;
  }
}

@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    if (ctx.switchToHttp().getRequest().user?.role !== 'ADMIN') throw new ForbiddenException();
    return true;
  }
}

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): User => ctx.switchToHttp().getRequest().user);

@Global()
@Module({ providers: [Db, AuthGuard], exports: [Db, AuthGuard] })
export class CommonModule {}
