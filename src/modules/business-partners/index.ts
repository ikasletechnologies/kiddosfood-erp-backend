import { Router } from 'express';
import { BusinessPartnerController } from './business-partner.controller';
import { authenticate, authorizeRole } from '../../middleware/rbac.middleware';
import { ownFranchiseOnly, owns } from '../../middleware/branch-scope.middleware';

const router = Router();

router.get('/', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownFranchiseOnly, BusinessPartnerController.getAll);
router.post('/', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), ownFranchiseOnly, BusinessPartnerController.create);
router.delete('/:id', authenticate, authorizeRole(['SUPER_ADMIN', 'FRANCHISE_ADMIN']), owns('businessPartner'), BusinessPartnerController.delete);

export default router;
