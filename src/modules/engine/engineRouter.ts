import express from 'express';
import EngineController from './engineController.ts';

const router = express.Router();

router.get('/status', EngineController.status);
router.get('/default-workflow', EngineController.defaultWorkflow);
router.get('/autotune', EngineController.autotune);

export default router;
