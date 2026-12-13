import type { NextFunction, Request, Response } from "express";
import type { UserRole } from "../config/constants.js";
import { AppError } from "../lib/errors.js";

export function requireRole(...roles: UserRole[]) {
  const allowed = new Set<UserRole>(roles);

  return function roleGuard(req: Request, _res: Response, next: NextFunction): void {
    if (!req.user) {
      next(new AppError(401, "UNAUTHENTICATED", "Authentication is required."));
      return;
    }
    if (!allowed.has(req.user.role)) {
      next(new AppError(403, "FORBIDDEN", "You do not have permission to perform this action."));
      return;
    }
    next();
  };
}
