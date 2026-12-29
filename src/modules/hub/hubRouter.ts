import express from 'express';
import HubController from './hubController.ts';

const router = express.Router();

router.get('/models', HubController.list);
router.get('/models/:modelId', HubController.getOne);
router.post('/models/:modelId/install', HubController.install);
router.delete('/models/:modelId', HubController.remove);

export default router;
