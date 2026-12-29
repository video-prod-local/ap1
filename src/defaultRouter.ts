import express from 'express';
import CatalogRouter from './modules/catalog/catalogRouter.ts';
import GenerationRouter from './modules/generations/generationRouter.ts';
import AssetRouter from './modules/assets/assetRouter.ts';
import JobRouter from './modules/jobs/jobRouter.ts';
import EngineRouter from './modules/engine/engineRouter.ts';

const router = express.Router();

router.use('/catalog', CatalogRouter); // modelos, detalhe e plan
router.use('/generations', GenerationRouter); // takes: criar/listar/ver/cancelar/excluir
router.use('/assets', AssetRouter); // upload de referências + biblioteca
router.use('/jobs', JobRouter); // fila: listar/ver/cancelar
router.use('/engine', EngineRouter); // status do motor/catálogo/ffmpeg

export default router;
