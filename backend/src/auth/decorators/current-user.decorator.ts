import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';

export const CurrentUser = createParamDecorator(
  (data: unknown, ctx: ExecutionContext) => {
    const request = ctx
      .switchToHttp()
      .getRequest<Request & { user: JwtPayload }>();
    return request.user;
  },
);

// JwtStrategy.validate()가 반환하는 값과 같아야 한다.
export interface JwtPayload {
  id: number;
  nickname: string;
  role: string;
}
