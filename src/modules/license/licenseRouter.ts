import express from 'express';
import LicenseController from './licenseController.ts';

const router = express.Router();

router.get('/', LicenseController.status);
router.post('/activate', LicenseController.activate);
router.delete('/', LicenseController.remove);

export default router;
