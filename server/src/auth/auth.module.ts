import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';

import { AccessRequestsService } from './access-requests.service';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './jwt.strategy';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';
import { UserModule } from '../user/user.module';

@Global()
@Module({
  imports: [
    PassportModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('jwt.accessSecret'),
        signOptions: { expiresIn: (config.get<string>('jwt.accessExpires') || '15m') as unknown as number },
      }),
    }),
    UserModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, AccessRequestsService, JwtStrategy, JwtAuthGuard, RolesGuard],
  exports: [AuthService, AccessRequestsService, JwtAuthGuard, RolesGuard, JwtModule],
})
export class AuthModule { }