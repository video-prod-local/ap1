import express from 'express';
import EngineController from './engineController.ts';

const router = express.Router();

router.get('/status', EngineController.status);

export default router;
