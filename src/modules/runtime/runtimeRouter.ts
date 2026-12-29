import express from 'express';
import RuntimeController from './runtimeController.ts';

const router = express.Router();

router.get('/models', RuntimeController.status);
router.post('/models/unload-all', RuntimeController.unloadAll);
router.post('/models/:modelId/load', RuntimeController.load);
router.post('/models/:modelId/unload', RuntimeController.unload);

export default router;
