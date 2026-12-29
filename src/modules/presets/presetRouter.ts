import express from 'express';
import PresetController from './presetController.ts';

const router = express.Router();

router.get('/', PresetController.list);
router.post('/', PresetController.create);
router.delete('/:presetId', PresetController.remove);

export default router;
