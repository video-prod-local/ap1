import express from 'express';
import ReferenceController from './referenceController.ts';

const router = express.Router();

router.get('/', ReferenceController.list);
router.post('/analyze', ReferenceController.analyze);
router.delete('/:referenceId', ReferenceController.removeLink);

export default router;
