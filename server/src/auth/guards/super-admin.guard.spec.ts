import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminController } from '../../admin/admin.controller';
import { SuperAdminGuard } from './super-admin.guard';

const guard = new SuperAdminGuard(new Reflector());
function context(handler: Function, user: object, controller: Function = AdminController) {
  return {
    getClass: () => controller,
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('Staff console cutover', () => {
  const support = { sid: 'support', impersonatorSid: 'origin', impersonatedBy: 'staff' };
  it('denies even previously issued super-admin JWTs on every legacy tool', () => {
    for (const [name, handler] of Object.entries(Object.getOwnPropertyDescriptors(AdminController.prototype))) {
      if (name === 'constructor') continue;
      for (const user of [{ role: 'OWNER' }, { isSuperAdmin: true }, {}]) {
        expect(() => guard.canActivate(context(handler.value, user))).toThrow(ForbiddenException);
      }
      if (name !== 'stop') {
        expect(() => guard.canActivate(context(handler.value, support))).toThrow(ForbiddenException);
      }
    }
  });
  it('lets a supported legacy session exit and rejects missing session references', () => {
    expect(guard.canActivate(context(AdminController.prototype.stop, support))).toBe(true);
    expect(() => guard.canActivate(context(AdminController.prototype.stop, { impersonatedBy: 'staff' })))
      .toThrow(ForbiddenException);
  });
  it('leaves ordinary merchant routes alone', () => {
    expect(guard.canActivate(context(() => {}, {}, class Merchant {}))).toBe(true);
  });
});
