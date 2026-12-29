import express from 'express';
import ProjectController from './projectController.ts';

const router = express.Router();

router.get('/', ProjectController.list);
router.post('/', ProjectController.create);
router.get('/:projectId', ProjectController.getOne);
router.patch('/:projectId', ProjectController.update);
router.delete('/:projectId', ProjectController.remove);

// Workflow (grafo interno)
router.put('/:projectId/workflow', ProjectController.putWorkflow);
router.post('/:projectId/workflow/reset', ProjectController.resetWorkflow);

// Cenas
router.put('/:projectId/scenes/reorder', ProjectController.reorderScenes);
router.post('/:projectId/scenes', ProjectController.addScene);
router.patch('/:projectId/scenes/:sceneId', ProjectController.updateScene);
router.delete('/:projectId/scenes/:sceneId', ProjectController.deleteScene);
router.post('/:projectId/scenes/:sceneId/rerun', ProjectController.rerunScene);

// Gates e execução
router.post('/:projectId/gates/:gate/approve', ProjectController.approveGate);
router.post('/:projectId/gates/:gate/reject', ProjectController.rejectGate);
router.post('/:projectId/run', ProjectController.run);

export default router;
