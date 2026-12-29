import express from 'express';
import CatalogRouter from './modules/catalog/catalogRouter.ts';
import GenerationRouter from './modules/generations/generationRouter.ts';
import AssetRouter from './modules/assets/assetRouter.ts';
import JobRouter from './modules/jobs/jobRouter.ts';
import EngineRouter from './modules/engine/engineRouter.ts';
import ProjectRouter from './modules/projects/projectRouter.ts';
import HubRouter from './modules/hub/hubRouter.ts';
import RuntimeRouter from './modules/runtime/runtimeRouter.ts';
import SettingsRouter from './modules/settings/settingsRouter.ts';
import LlmRouter from './modules/llm/llmRouter.ts';
import PresetRouter from './modules/presets/presetRouter.ts';
import ReferenceRouter from './modules/references/referenceRouter.ts';
import EditorRouter from './modules/editor/editorRouter.ts';
import CharacterRouter from './modules/characters/characterRouter.ts';
import LicenseRouter from './modules/license/licenseRouter.ts';

const router = express.Router();

router.use('/hub', HubRouter); // Hub de modelos: instalar (download direto do repo público) / remover
router.use('/runtime', RuntimeRouter); // modelos carregados (estilo LM Studio): carregar/ejetar
router.use('/settings', SettingsRouter); // chaves de API opcionais (guardadas só localmente, mascaradas)
router.use('/llm', LlmRouter); // LLM local/nuvem: melhorar prompt
router.use('/presets', PresetRouter); // receitas do Gerador Guiado
router.use('/references', ReferenceRouter); // referências do Gerador: analisar imagem/vídeo/link com VLM local
router.use('/editor', EditorRouter); // Editor com timeline multi-faixa (vídeo/texto/áudio) e exportação ffmpeg
router.use('/characters', CharacterRouter); // biblioteca global de personagens reutilizáveis entre projetos
router.use('/license', LicenseRouter); // licença offline Ed25519 (status/ativar/remover)
router.use('/projects', ProjectRouter); // projetos: cofre, cenas, gates por hash, workflow, run
router.use('/catalog', CatalogRouter); // modelos, detalhe e plan
router.use('/generations', GenerationRouter); // takes: criar/listar/ver/cancelar/excluir
router.use('/assets', AssetRouter); // upload de referências + biblioteca
router.use('/jobs', JobRouter); // fila: listar/ver/cancelar
router.use('/engine', EngineRouter); // status do motor/catálogo/ffmpeg

export default router;
