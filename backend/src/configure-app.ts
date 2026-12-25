import {
  ClassSerializerInterceptor,
  type INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { configureOutboundConnections } from './common/outbound-connection';

export function configureApp(app: INestApplication): void {
  configureOutboundConnections();

  const configService = app.get(ConfigService);

  // Nginx 한 단계만 신뢰해 요청 제한이 방문자 IP별로 동작하게 한다.
  (app as NestExpressApplication).set('trust proxy', 1);

  app.use(cookieParser());
  app.setGlobalPrefix('api');

  const corsOrigin = configService.get<string>(
    'CORS_ORIGIN',
    'http://localhost:3000',
  );
  const origin = corsOrigin.includes(',')
    ? corsOrigin.split(',').map((value) => value.trim())
    : corsOrigin;
  app.enableCors({
    origin,
    credentials: true,
  });

  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
}
