import express from 'express';
import AssetController from './assetController.ts';

const router = express.Router();

router.post('/', AssetController.uploadHandler);
router.get('/', AssetController.list);
router.get('/:assetId', AssetController.getOne);
router.delete('/:assetId', AssetController.remove);

export default router;
