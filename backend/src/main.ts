import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { clientOrigins } from './config/configuration';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';

// optional OpenTelemetry tracing, turned on by an env variable
async function bootstrapTracing(): Promise<void> {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return;
  try {
    const { NodeSDK } = await import('@opentelemetry/sdk-node');
    const { OTLPTraceExporter } = await import(
      '@opentelemetry/exporter-trace-otlp-http'
    );
    const { resourceFromAttributes } = await import('@opentelemetry/resources');
    const {
      ATTR_SERVICE_NAME,
    } = await import('@opentelemetry/semantic-conventions');
    const {
      getNodeAutoInstrumentations,
    } = await import('@opentelemetry/auto-instrumentations-node');

    const sdk = new NodeSDK({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: 'absolutecinema-api',
      }),
      traceExporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
      instrumentations: [getNodeAutoInstrumentations()],
    });
    await sdk.start();
  } catch {
    // tracing is observability sugar — never block API boot on it
  }
}

// starts the API: global pipes, filters, CORS, Swagger and listening on the port
async function bootstrap(): Promise<void> {
  await bootstrapTracing();

  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  app.setGlobalPrefix('api');

  if (process.env.NODE_ENV !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('AbsoluteCinema API')
      .setDescription('VoD platform REST API — see docs/api-contract.md for the authoritative contract')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    SwaggerModule.setup(
      'api/docs',
      app,
      SwaggerModule.createDocument(app, swaggerConfig),
    );
  }

  // Behind a reverse proxy (Caddy) req.ip must be the real client for rate limiting.
  if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
  app.enableCors({
    exposedHeaders: ['Location', 'Upload-Offset', 'Upload-Length', 'Tus-Resumable', 'Tus-Version', 'Tus-Extension', 'Tus-Checksum-Algorithm', 'Tus-Max-Size'],
    origin: clientOrigins(),
    credentials: true,
  });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, transform: true }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new LoggingInterceptor());

  const port = Number.parseInt(process.env.PORT ?? '4000', 10);
  await app.listen(port);
  // Large chunks may take several minutes on a slow connection.
  app.getHttpServer().requestTimeout = 15 * 60 * 1000;
  console.log(`AbsoluteCinema API listening on http://localhost:${port}/api`);
}

void bootstrap();
