import 'reflect-metadata';
import { Module, OnModuleDestroy, OnModuleInit, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { join } from 'node:path';
import { AdminController } from './admin';
import { CatalogueController, FavouriteController } from './catalogue';
import { CommonModule } from './common';
import { OrdersController, OrdersService } from './orders';
import { PartnerController } from './partners';
import { AddressController, ParcelController, StoresController } from './places';
import { CallService, CustomerCallController, RiderAdminController, RiderController, SandboxCalls } from './riders';
import { SupportAdminController, SupportController } from './support';
import { PaymentsController, SandboxProvider } from './payments';

@Module({
  imports: [CommonModule],
  controllers: [CatalogueController, FavouriteController, PartnerController, OrdersController, PaymentsController, AdminController, StoresController, AddressController, ParcelController, SupportController, SupportAdminController, CustomerCallController, RiderController, RiderAdminController],
  providers: [OrdersService, SandboxProvider, SandboxCalls, CallService],
})
export class AppModule implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  constructor(private orders: OrdersService) {}
  onModuleInit() {
    // Releases unpaid holds. Safe to run on several servers because each order is row-locked.
    this.timer = setInterval(() => this.orders.expireDue().catch((e) => console.error('Expiry sweep failed', e)), 30_000);
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
}

export async function createApp() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, logger: process.env.NODE_ENV === 'test' ? ['error'] : ['log', 'warn', 'error'] });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: false, transform: true }));
  app.enableCors({ origin: process.env.CORS_ORIGIN?.split(',') ?? (process.env.NODE_ENV === 'production' ? false : true) });
  app.useStaticAssets(join(__dirname, '..', 'public'), { prefix: '/static/' });
  app.enableShutdownHooks();
  SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, new DocumentBuilder().setTitle('Muma Greet API').addBearerAuth().build()));
  return app;
}
