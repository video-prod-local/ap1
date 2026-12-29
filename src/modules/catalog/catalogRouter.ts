import express from 'express';
import CatalogController from './catalogController.ts';

const router = express.Router();

router.get('/models', CatalogController.list);
router.get('/models/:modelId', CatalogController.getOne);
router.post('/plan', CatalogController.plan);

export default router;
