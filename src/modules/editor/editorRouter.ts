import express from 'express';
import EditorController from './editorController.ts';

const router = express.Router();

router.get('/', EditorController.list);
router.post('/', EditorController.create);
router.get('/:editorProjectId', EditorController.getOne);
router.patch('/:editorProjectId', EditorController.update);
router.delete('/:editorProjectId', EditorController.remove);
router.post('/:editorProjectId/export', EditorController.exportVideo);
router.post('/:editorProjectId/frame', EditorController.frame);
router.post('/:editorProjectId/subtitles/transcribe', EditorController.transcribeSubtitles);

export default router;
