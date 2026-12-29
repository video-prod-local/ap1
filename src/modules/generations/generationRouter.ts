import express from 'express';
import GenerationController from './generationController.ts';

const router = express.Router();

router.post('/', GenerationController.create);
router.get('/', GenerationController.list);
router.get('/:generationId', GenerationController.getOne);
router.post('/:generationId/cancel', GenerationController.cancel);
router.delete('/:generationId', GenerationController.remove);

export default router;
