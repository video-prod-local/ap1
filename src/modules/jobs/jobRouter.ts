import express from 'express';
import JobController from './jobController.ts';

const router = express.Router();

router.get('/', JobController.list);
router.get('/:jobId', JobController.getOne);
router.post('/:jobId/cancel', JobController.cancel);

export default router;
