import prisma from '../../lib/prisma';

export class AuditService {
  /** Most events one request may return. */
  static readonly MAX_LOGS = 2000;

  /**
   * Log a system activity
   */
  static async log(data: {
    userId: string;
    action: string;
    entityType?: string;
    entityId?: string;
    targetFranchiseId?: string;
    details?: any;
  }) {
    try {
      return await prisma.activityLog.create({
        data: {
          userId: data.userId,
          action: data.action,
          entityType: data.entityType,
          entityId: data.entityId,
          targetFranchiseId: data.targetFranchiseId,
          details: data.details || {}
        }
      });
    } catch (error) {
      console.error('Failed to create audit log:', error);
      // We don't throw here to avoid crashing the main transaction
    }
  }

  /**
   * Fetch logs for Super Admin review
   */
  static async getLogs(filters: {
    franchiseId?: string;
    userId?: string;
    action?: string;
    entityType?: string;
    startDate?: Date;
    endDate?: Date;
    take?: number;
    skip?: number;
  }) {
    const take = Math.min(Math.max(filters.take || 50, 1), AuditService.MAX_LOGS);
    const skip = Math.max(filters.skip || 0, 0);
    const period = { gte: filters.startDate, lte: filters.endDate };

    // User and approval events are in ActivityLog; every other module (stock,
    // purchase, orders, finance, shipping) writes AuditLog through lib/audit-log.
    // Both are read up to the end of the asked page, then joined by time.
    const branchUserIds = filters.franchiseId
      ? (await prisma.user.findMany({ where: { franchiseId: filters.franchiseId }, select: { id: true } })).map(u => u.id)
      : [];
    const [activity, changes] = await Promise.all([
      prisma.activityLog.findMany({
        where: {
          targetFranchiseId: filters.franchiseId,
          userId: filters.userId,
          action: filters.action,
          entityType: filters.entityType,
          createdAt: period
        },
        include: {
          user: { select: { fullName: true, role: true } },
          franchise: { select: { name: true } }
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: skip + take
      }),
      prisma.auditLog.findMany({
        where: {
          performedBy: filters.userId,
          action: filters.action,
          module: filters.entityType,
          timestamp: period,
          ...(filters.franchiseId ? {
            OR: [
              { performedBy: { in: branchUserIds } },
              { newValue: { path: ['actor', 'franchiseId'], equals: filters.franchiseId } }
            ]
          } : {})
        },
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
        take: skip + take
      })
    ]);

    const userIds = [...new Set(changes.map(c => c.performedBy).filter((id): id is string => !!id))];
    const users = new Map((await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, fullName: true, role: true, franchise: { select: { name: true } } }
    })).map(u => [u.id, u]));

    const fromChanges = changes.map(c => {
      const user = c.performedBy ? users.get(c.performedBy) : undefined;
      return {
        id: c.id,
        userId: c.performedBy,
        action: c.action,
        entityType: c.module,
        entityId: c.recordId,
        details: { before: c.oldValue, after: c.newValue },
        createdAt: c.timestamp,
        // Setup scripts and automatic jobs write a plain name instead of a user id.
        user: user ? { fullName: user.fullName, role: user.role as string } : { fullName: c.performedBy || 'System', role: 'SYSTEM' },
        franchise: user?.franchise || null
      };
    });

    return [...activity, ...fromChanges]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1))
      .slice(skip, skip + take);
  }
}
