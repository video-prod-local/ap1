import express from 'express';
import LlmController from './llmController.ts';

const router = express.Router();

router.post('/enhance', LlmController.enhance);

export default router;
