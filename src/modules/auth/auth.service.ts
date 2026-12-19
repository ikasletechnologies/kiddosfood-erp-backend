import bcrypt from 'bcryptjs';
import prisma from '../../lib/prisma';
import { JwtUtil, TokenPayload } from '../../lib/jwt.util';
import { AppError } from '../../middleware/error.middleware';
import { UserRole } from '@prisma/client';
import { writeAuditLog } from '../../lib/audit-log';

/** Deleting or deactivating a franchise must also end access for its logins. */
async function assertFranchiseOpen(user: { role: UserRole; franchiseId: string | null }) {
  if (user.role !== UserRole.FRANCHISE_ADMIN || !user.franchiseId) return;
  const franchise = await prisma.franchise.findUnique({ where: { id: user.franchiseId }, select: { status: true } });
  if (franchise?.status === 'DELETED') throw new AppError('This franchise has been removed. Please contact the Super Admin.', 403);
  if (franchise && franchise.status !== 'ACTIVE') throw new AppError('This franchise is inactive. Please contact the Super Admin.', 403);
}

export class AuthService {
  static async hashPassword(password: string): Promise<string> {
    const salt = await bcrypt.genSalt(10);
    return bcrypt.hash(password, salt);
  }

  static async comparePassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  static async login(identifier: string, password: string) {
    // 1. Find user by email or phone
    // Spaces and capitals are typing noise in an email (phone keyboards
    // capitalise the first letter), so they must not fail a correct login. An
    // exact match still wins where two old accounts differ only by capitals.
    const id = identifier.trim();
    const matches = await prisma.user.findMany({
      where: {
        OR: [
          { email: { equals: id.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } },
          { phone: id }
        ]
      },
      // passwordHash is globally omitted (src/lib/prisma.ts); login is the one reader.
      omit: { passwordHash: false }
    });
    const user = matches.find(m => m.email === id || m.phone === id) ?? (matches.length === 1 ? matches[0] : null);

    if (!user) throw new AppError('Invalid credentials', 401);
    if (!user.is_active) throw new AppError('Account is inactive. Please contact admin.', 403);

    // 2. Check password
    const isMatch = await this.comparePassword(password, user.passwordHash);
    if (!isMatch) throw new AppError('Invalid credentials', 401);
    await assertFranchiseOpen(user);

    // 3. Prepare payload
    const payload: TokenPayload = {
      userId: user.id,
      email: user.email || undefined,
      role: user.role,
      franchiseId: user.franchiseId,
      branchId: user.branchId,
    };

    // 4. Generate Tokens
    const accessToken = JwtUtil.generateAccessToken(payload);
    const refreshToken = JwtUtil.generateRefreshToken(payload);

    // 5. Store Refresh Token in DB
    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
      }
    });

    return {
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        franchiseId: user.franchiseId,
      }
    };
  }

  static async refresh(refreshToken: string) {
    // 1. Verify token signature
    const payload = JwtUtil.verifyRefreshToken(refreshToken);
    if (!payload) throw new AppError('Invalid refresh token', 401);

    // 2. Check DB
    const storedToken = await prisma.refreshToken.findUnique({
      where: { token: refreshToken },
      include: { user: true }
    });

    if (!storedToken) throw new AppError('Refresh token not found', 401);

    const now = new Date();
    const isGracePeriod = storedToken.rotatedAt && (now.getTime() - storedToken.rotatedAt.getTime() < 30000); // 30s grace

    if ((storedToken.isRevoked && !isGracePeriod) || storedToken.expiresAt < now) {
      throw new AppError('Refresh token expired or revoked', 401);
    }

    // 3. Rotation: Mark current as rotated/revoked
    if (!storedToken.isRevoked) {
      await prisma.refreshToken.update({
        where: { id: storedToken.id },
        data: { isRevoked: true, rotatedAt: now }
      });
    }

    const user = storedToken.user;
    // A deactivated account must not keep minting tokens via refresh.
    if (!user.is_active) throw new AppError('Account is inactive. Please contact admin.', 403);
    await assertFranchiseOpen(user);
    const newPayload: TokenPayload = {
      userId: user.id,
      email: user.email || undefined,
      role: user.role,
      franchiseId: user.franchiseId,
      branchId: user.branchId,
    };

    const newAccessToken = JwtUtil.generateAccessToken(newPayload);
    const newRefreshToken = JwtUtil.generateRefreshToken(newPayload);

    await prisma.refreshToken.create({
      data: {
        userId: user.id,
        token: newRefreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      }
    });

    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken
    };
  }

  static async logout(refreshToken: unknown) {
    // Without a token the filter would be empty and end every user's session.
    if (typeof refreshToken !== 'string' || !refreshToken) return;
    await prisma.refreshToken.deleteMany({
      where: { token: refreshToken }
    });
  }

  static async register(
    data: { fullName: string; email: string; phone?: string; password: string; role?: UserRole; franchiseId?: string },
    actingUser?: { userId?: string; role?: string; franchiseId?: string | null } | null
  ) {
    // Audit C-01 (defence in depth behind the route guard): only an
    // authenticated SUPER_ADMIN may create accounts, and only that caller's
    // request may carry a role. No anonymous path can reach the insert below.
    if (!actingUser || actingUser.role !== 'SUPER_ADMIN') {
      throw new AppError('Forbidden: only a Super Admin can create user accounts', 403);
    }

    // 1. Check if user exists
    const existing = await prisma.user.findFirst({
      where: {
        OR: [
          { email: data.email },
          ...(data.phone ? [{ phone: data.phone }] : [])
        ]
      }
    });

    if (existing) {
      throw new AppError('User with this email or phone already exists', 400);
    }

    const role = data.role || UserRole.FRANCHISE_ADMIN;
    const { resolveLoginFranchise } = await import('../users/user.service');
    const franchiseId = await resolveLoginFranchise(role, data.franchiseId);

    // 2. Hash password
    const passwordHash = await this.hashPassword(data.password);

    // 3. Create user + audit record atomically
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          fullName: data.fullName,
          email: data.email,
          phone: data.phone,
          passwordHash,
          role,
          franchiseId,
          is_active: true
        }
      });
      await writeAuditLog(tx, {
        module: 'AUTH',
        action: 'USER_REGISTERED',
        recordId: created.id,
        newValue: { email: created.email, role: created.role },
        actor: { userId: actingUser.userId, role: actingUser.role, franchiseId: actingUser.franchiseId ?? null }
      });
      return created;
    });

    return {
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      role: user.role
    };
  }
}
