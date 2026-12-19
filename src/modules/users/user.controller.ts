import { Request, Response } from 'express';
import { UserService } from './user.service';

export class UserController {
  static async getAll(req: Request, res: Response) {
    try {
      const skip = parseInt(req.query.skip as string) || 0;
      const take = parseInt(req.query.take as string) || 20;
      const users = await UserService.getAll(skip, take);
      res.json(users);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getByFranchise(req: Request, res: Response) {
    try {
      const users = await UserService.getByFranchiseAsActor(req.params.id, (req as any).user || {});
      res.json(users);
    } catch (error) {
      res.status((error as any).statusCode || 500).json({ error: (error as Error).message });
    }
  }

  static async create(req: Request, res: Response) {
    try {
      const actingUserId = (req as any).user?.userId;
      const user = await UserService.create(req.body, actingUserId);
      res.status(201).json(user);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async update(req: Request, res: Response) {
    try {
      const actingUserId = (req as any).user?.userId;
      const user = await UserService.update(req.params.id, req.body, actingUserId);
      res.json(user);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  }

  static async resetPassword(req: Request, res: Response) {
    try {
      const { password } = req.body;
      if (!password) {
        return res.status(400).json({ error: 'Password is required' });
      }
      await UserService.resetPasswordAsActor(req.params.id, password, (req as any).user || {});
      res.json({ message: 'Password reset successfully' });
    } catch (error) {
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message });
    }
  }

  static async getOne(req: Request, res: Response) {
    try {
      const user = await UserService.getById(req.params.id);
      if (!user) return res.status(404).json({ error: 'User not found' });
      res.json(user);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async getMe(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      if (!user || !user.userId) return res.status(401).json({ error: 'Unauthorized' });
      
      const dbUser = await UserService.getById(user.userId);
      res.json(dbUser);
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }

  static async updateMe(req: Request, res: Response) {
    try {
      const user = (req as any).user;
      if (!user || !user.userId) return res.status(401).json({ error: 'Unauthorized' });

      const { fullName, phone } = req.body;
      const updated = await UserService.update(user.userId, { fullName, phone });
      res.json(updated);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  }

  static async changeOwnPassword(req: Request, res: Response) {
    try {
      const { password, currentPassword, refreshToken } = req.body;
      const user = (req as any).user;
      
      if (!password) {
        return res.status(400).json({ error: 'Password is required' });
      }
      
      if (!user || !user.userId) {
        return res.status(401).json({ error: 'Unauthorized' });
      }

      await UserService.changeOwnPassword(user.userId, currentPassword, password, refreshToken);
      res.json({ message: 'Password updated successfully' });
    } catch (error) {
      res.status((error as any).statusCode || 400).json({ error: (error as Error).message });
    }
  }

  static async delete(req: Request, res: Response) {
    try {
      const actingUserId = (req as any).user?.userId;
      await UserService.delete(req.params.id, actingUserId);
      res.json({ message: 'User deleted successfully' });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  }
}
