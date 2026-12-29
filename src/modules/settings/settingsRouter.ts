import express from 'express';
import SettingsController from './settingsController.ts';

const router = express.Router();

router.get('/api-keys', SettingsController.listKeys);
router.put('/api-keys/:providerId', SettingsController.setKey);
router.delete('/api-keys/:providerId', SettingsController.removeKey);

export default router;
