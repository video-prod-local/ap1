import express from 'express';
import CharacterController from './characterController.ts';

const router = express.Router();

router.get('/', CharacterController.list);
router.post('/', CharacterController.create);
router.patch('/:characterId', CharacterController.update);
router.delete('/:characterId', CharacterController.remove);

export default router;
