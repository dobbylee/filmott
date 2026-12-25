import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { StreamingAvailabilityService } from './streaming-availability.service';

@Module({
  imports: [
    HttpModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        baseURL: 'https://api.movieofthenight.com/v4',
        headers: {
          'X-API-Key': configService.get<string>(
            'STREAMING_AVAILABILITY_API_KEY',
            '',
          ),
        },
        timeout: 15000,
      }),
    }),
  ],
  providers: [StreamingAvailabilityService],
  exports: [StreamingAvailabilityService],
})
export class StreamingAvailabilityModule {}
