import prisma from '../../lib/prisma';
import { AttemptLimiter } from '../../middleware/attempt-limit.middleware';
import { AuthService } from '../auth/auth.service';
import { AppError } from '../../middleware/error.middleware';
import { AuditService } from '../audit/audit.service';
import { UserRole } from '@prisma/client';
import { writeAuditLog } from '../../lib/audit-log';

export const MIN_PASSWORD_LENGTH = 8;
const ownPasswordAttempts = new AttemptLimiter(10, 15 * 60 * 1000);

export function assertStrongPassword(password: unknown) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new AppError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, 400);
  }
}

const cleanId = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' && value !== 'undefined' && value !== 'null' ? value : null;

/**
 * Every franchise login must belong to a franchise: without one the account
 * sees empty lists and cannot save anything. A Super Admin works for HQ and is
 * never tied to one.
 */
export async function resolveLoginFranchise(role: UserRole, franchiseId: unknown, db: any = prisma): Promise<string | null> {
  if (role !== UserRole.FRANCHISE_ADMIN) return null;
  const id = cleanId(franchiseId);
  if (!id) throw new AppError('Select the franchise this login belongs to.', 400);
  const franchise = await db.franchise.findUnique({ where: { id }, select: { status: true } });
  if (!franchise || franchise.status === 'DELETED') throw new AppError('The selected franchise was not found.', 400);
  return id;
}

export class UserService {
  static async getAll(skip = 0, take = 20) {
    return prisma.user.findMany({
      skip,
      take,
      include: { franchise: true },
      orderBy: { createdAt: 'desc' }
    });
  }

  static async getById(id: string) {
    return prisma.user.findUnique({
      where: { id },
      include: { franchise: true }
    });
  }

  static async getByFranchise(franchiseId: string) {
    return prisma.user.findMany({
      where: { franchiseId }
    });
  }

  static async create(data: {
    fullName: string;
    email: string;
    phone?: string;
    password?: string;
    role?: UserRole;
    franchiseId?: string;
    branchId?: string;
  }, actingUserId?: string) {
    try {
      // 1. Check if user exists (login matches the email exactly, so a second
      // spelling of one address would be a confusing duplicate)
      const email = typeof data.email === 'string' ? data.email.trim() : '';
      if (!email) throw new AppError('Email is required', 400);
      const existing = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
      if (existing) throw new AppError('User with this email already exists', 400);

      // 2. Hash Password — no default password: a missing/short one used to
      // silently become 'admin123'.
      assertStrongPassword(data.password);
      const passwordHash = await AuthService.hashPassword(data.password!);

      // 3. Cleanup IDs
      const role = data.role || UserRole.FRANCHISE_ADMIN;
      const franchiseId = await resolveLoginFranchise(role, data.franchiseId);
      const branchId = cleanId(data.branchId);

      // 4. Create
      const created = await prisma.user.create({
        data: {
          fullName: data.fullName,
          email,
          phone: data.phone,
          passwordHash,
          role,
          franchiseId: franchiseId,
          branchId: branchId,
          is_active: true
        },
        include: { franchise: true }
      });

      if (actingUserId) {
        await AuditService.log({
          userId: actingUserId,
          action: 'USER_CREATED',
          entityType: 'User',
          entityId: created.id,
          targetFranchiseId: franchiseId || undefined,
          details: { fullName: created.fullName, email: created.email, role: created.role },
        });
      }

      return created;
    } catch (error) {
      console.error('[UserService.create] Detailed Error:', error);
      throw error;
    }
  }

  /** Own password change: needs the current password and ends every other session. */
  static async changeOwnPassword(userId: string, currentPassword: unknown, newPassword: string, keepRefreshToken?: unknown) {
    assertStrongPassword(newPassword);
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true, role: true, franchiseId: true } });
    if (!user) throw new AppError('User not found', 404);
    ownPasswordAttempts.check(userId);
    if (typeof currentPassword !== 'string' || !(await AuthService.comparePassword(currentPassword, user.passwordHash))) {
      ownPasswordAttempts.fail(userId);
      throw new AppError('Current password is not correct.', 400);
    }
    ownPasswordAttempts.clear(userId);
    const passwordHash = await AuthService.hashPassword(newPassword);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      await tx.refreshToken.updateMany({
        where: { userId, isRevoked: false, ...(typeof keepRefreshToken === 'string' && keepRefreshToken ? { token: { not: keepRefreshToken } } : {}) },
        data: { isRevoked: true },
      });
      await writeAuditLog(tx, { module: 'USER', action: 'PASSWORD_CHANGED', recordId: userId, actor: { userId, role: user.role, franchiseId: user.franchiseId } });
    });
  }

  /**
   * Admin password reset (PATCH /api/users/:id/reset-password).
   * Audit C-01 follow-up: the route is open to FRANCHISE_ADMIN, and previously
   * any franchise admin could reset ANY account's password — including a
   * SUPER_ADMIN's — which is a direct account takeover. Now:
   *  - SUPER_ADMIN may reset any account;
   *  - FRANCHISE_ADMIN may reset only FRANCHISE_ADMIN accounts of their own
   *    franchise (never a SUPER_ADMIN, never another franchise).
   */
  static async resetPasswordAsActor(targetUserId: string, newPassword: string, actor: { userId?: string; role?: string; franchiseId?: string | null }) {
    assertStrongPassword(newPassword);
    const target = await prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true, role: true, franchiseId: true } });
    if (!target) throw new AppError('User not found', 404);

    if (actor.role !== 'SUPER_ADMIN') {
      const sameFranchise = !!actor.franchiseId && target.franchiseId === actor.franchiseId;
      if (actor.role !== 'FRANCHISE_ADMIN' || target.role === 'SUPER_ADMIN' || !sameFranchise) {
        throw new AppError('Forbidden: you can only reset passwords of users in your own franchise', 403);
      }
    }

    const passwordHash = await AuthService.hashPassword(newPassword);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: targetUserId }, data: { passwordHash } });
      // Existing sessions of the target must not survive a reset.
      await tx.refreshToken.updateMany({ where: { userId: targetUserId, isRevoked: false }, data: { isRevoked: true } });
      await writeAuditLog(tx, {
        module: 'USER',
        action: 'PASSWORD_RESET',
        recordId: targetUserId,
        newValue: { targetRole: target.role, targetFranchiseId: target.franchiseId },
        actor
      });
    });
  }

  /** GET /api/franchise/:id/users — franchise admins may only list their own franchise. */
  static async getByFranchiseAsActor(franchiseId: string, actor: { role?: string; franchiseId?: string | null }) {
    if (actor.role !== 'SUPER_ADMIN' && actor.franchiseId !== franchiseId) {
      throw new AppError('Forbidden: you can only view users of your own franchise', 403);
    }
    return this.getByFranchise(franchiseId);
  }

  static async update(id: string, data: any, actingUserId?: string) {
    try {
      const existingUser = await prisma.user.findUnique({ where: { id } });
      if (!existingUser) throw new AppError('User not found', 404);

      // Only real account fields: anything else in the body is ignored rather
      // than handed to the database.
      const updateData: any = {};
      for (const key of ['fullName', 'email', 'phone', 'role', 'franchiseId', 'branchId', 'is_active', 'password']) {
        if (data[key] !== undefined) updateData[key] = data[key];
      }
      if ('branchId' in updateData) updateData.branchId = cleanId(updateData.branchId);
      if ('role' in updateData || 'franchiseId' in updateData) {
        const wanted = 'franchiseId' in updateData ? updateData.franchiseId : existingUser.franchiseId;
        updateData.franchiseId = await resolveLoginFranchise(updateData.role ?? existingUser.role, wanted);
      }

      if (updateData.email) {
          const existing = await prisma.user.findFirst({
              where: { email: updateData.email, id: { not: id } }
          });
          if (existing) throw new AppError('Email already in use', 400);
      }

      // Handle password update if provided
      if (updateData.password && updateData.password.trim() !== '') {
        assertStrongPassword(updateData.password);
        updateData.passwordHash = await AuthService.hashPassword(updateData.password);
      }
      delete updateData.password;

      const updated = await prisma.user.update({
        where: { id },
        data: updateData,
        include: { franchise: true }
      });

      // Tokens carry the role and franchise, so old sessions must not outlive
      // a change of access or password.
      const accessChanged = updated.role !== existingUser.role || updated.franchiseId !== existingUser.franchiseId || (existingUser.is_active && !updated.is_active);
      if (accessChanged || updateData.passwordHash) {
        await prisma.refreshToken.updateMany({ where: { userId: id, isRevoked: false }, data: { isRevoked: true } });
      }

      if (actingUserId) {
        const roleChanged = 'role' in updateData && updateData.role !== existingUser.role;
        if (roleChanged) {
          await AuditService.log({
            userId: actingUserId,
            action: 'USER_ROLE_CHANGED',
            entityType: 'User',
            entityId: id,
            targetFranchiseId: updated.franchiseId || undefined,
            details: {
              from: { role: existingUser.role },
              to: { role: updated.role },
            },
          });
        } else {
          await AuditService.log({
            userId: actingUserId,
            action: 'USER_UPDATED',
            entityType: 'User',
            entityId: id,
            targetFranchiseId: updated.franchiseId || undefined,
            details: { fields: Object.keys(updateData) },
          });
        }
      }

      return updated;
    } catch (error) {
      console.error('[UserService.update] Detailed Error:', error);
      throw error;
    }
  }

  static async delete(id: string, actingUserId?: string) {
    const existing = await prisma.user.findUnique({ where: { id } });
    const deleted = await prisma.user.delete({ where: { id } });
    if (actingUserId && existing) {
      await AuditService.log({
        userId: actingUserId,
        action: 'USER_DELETED',
        entityType: 'User',
        entityId: id,
        targetFranchiseId: existing.franchiseId || undefined,
        details: { fullName: existing.fullName, email: existing.email },
      });
    }
    return deleted;
  }
}
