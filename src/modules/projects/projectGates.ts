import { canonicalJson, sha256Hex } from '../../helpers/hash.ts';
import type { GateKey, ProjectRecord, SceneDoc } from '../../types/project.ts';

// ============================================================================
// Gates por hash — o que está no vídeo final é exatamente o snapshot aprovado.
//   H_context    = sha256(canonicalJson(context) + canonicalJson(format) + canonicalJson(referenceAssetIds))
//   H_storyboard = sha256(H_context + canonicalJson(scenes[].{campos do roteiro}))
//   H_keyframes  = sha256(H_storyboard + canonicalJson(scenes[].{keyframeAssetId}))
//   H_final      = sha256(H_keyframes + canonicalJson(scenes[].{clipAssetId}) + canonicalJson({ finalAssetId }))
// ============================================================================

export interface ProjectHashes {
  context: string;
  storyboard: string;
  keyframes: string;
  final: string;
}

export type PublicHashes = Record<GateKey, string>;

export function sortedScenes(scenes: SceneDoc[]): SceneDoc[] {
  return [...scenes].sort((a, b) => a.order - b.order);
}

export function computeProjectHashes(project: ProjectRecord): ProjectHashes {
  const scenes = sortedScenes(project.scenes);
  const hContext = sha256Hex(canonicalJson(project.context) + canonicalJson(project.format) + canonicalJson(project.referenceAssetIds ?? []));
  const storyboardSnapshot = scenes.map((scene) => ({
    sceneId: scene.sceneId,
    title: scene.title,
    action: scene.action,
    durationSec: scene.durationSec,
    camera: scene.camera,
    onScreenText: scene.onScreenText,
    narration: scene.narration,
    prompt: scene.prompt,
    negativePrompt: scene.negativePrompt,
    seed: scene.seed,
    refAssetIds: scene.refAssetIds,
  }));
  const hStoryboard = sha256Hex(hContext + canonicalJson(storyboardSnapshot));
  const hKeyframes = sha256Hex(hStoryboard + canonicalJson(scenes.map((scene) => ({ keyframeAssetId: scene.keyframeAssetId }))));
  const hFinal = sha256Hex(
    hKeyframes +
      canonicalJson(scenes.map((scene) => ({ clipAssetId: scene.clipAssetId }))) +
      canonicalJson({ finalAssetId: project.finalAssetId }),
  );
  return { context: hContext, storyboard: hStoryboard, keyframes: hKeyframes, final: hFinal };
}

export function publicHashes(project: ProjectRecord): PublicHashes {
  const hashes = computeProjectHashes(project);
  return { storyboard: hashes.storyboard, keyframes: hashes.keyframes, final: hashes.final };
}

/** Hash da lista de clipes (para saber se o final montado ficou desatualizado). */
export function computeClipListHash(project: ProjectRecord): string {
  return sha256Hex(canonicalJson(sortedScenes(project.scenes).map((scene) => ({ sceneId: scene.sceneId, clipAssetId: scene.clipAssetId }))));
}

export function isGateApproved(gate: ProjectRecord['gates'][GateKey], currentHash: string): boolean {
  return gate.status === 'approved' && gate.hash === currentHash;
}

/** Validade efetiva considerando pré-requisitos em cadeia (keyframes exige storyboard; final exige keyframes). */
export function gateValidity(project: ProjectRecord, hashes: ProjectHashes = computeProjectHashes(project)): Record<GateKey, boolean> {
  const storyboard = isGateApproved(project.gates.storyboard, hashes.storyboard);
  const keyframes = storyboard && isGateApproved(project.gates.keyframes, hashes.keyframes);
  const final = keyframes && isGateApproved(project.gates.final, hashes.final);
  return { storyboard, keyframes, final };
}

/**
 * Reavalia os gates contra os hashes atuais. Aprovação cujo hash divergiu (ou
 * cujo pré-requisito caiu) volta para `pending` com o motivo registrado.
 * Mutates `gate` in place; retorna true se algo mudou.
 */
export function evaluateGates(project: ProjectRecord): boolean {
  const hashes = computeProjectHashes(project);
  let changed = false;

  /** Só invalida quando o gate está aprovado E o snapshot atual divergiu (ou o pré-requisito caiu). */
  const invalidateIfStale = (key: GateKey, reason: string, isStale: boolean) => {
    const gate = project.gates[key];
    if (gate.status === 'approved' && isStale) {
      gate.status = 'pending';
      gate.hash = null;
      gate.approvedAt = null;
      gate.approvedBy = null;
      gate.note = reason;
      changed = true;
    }
  };

  const storyboardGate = project.gates.storyboard;
  const storyboardStale = storyboardGate.hash !== hashes.storyboard;
  invalidateIfStale('storyboard', 'Aprovação invalidada — o contexto ou o roteiro mudou.', storyboardStale);

  const storyboardValid = storyboardGate.status === 'approved' && storyboardGate.hash === hashes.storyboard;
  const keyframesGate = project.gates.keyframes;
  const keyframesStale = keyframesGate.hash !== hashes.keyframes || !storyboardValid;
  invalidateIfStale('keyframes', 'Aprovação invalidada — os keyframes (ou o roteiro aprovado) mudaram.', keyframesStale);

  const keyframesValid = storyboardValid && keyframesGate.status === 'approved' && keyframesGate.hash === hashes.keyframes;
  const finalGate = project.gates.final;
  const finalStale = finalGate.hash !== hashes.final || !keyframesValid;
  invalidateIfStale('final', 'Aprovação invalidada — o corte final (ou os keyframes aprovados) mudou.', finalStale);

  return changed;
}

// --- Pré-condições de aprovação (ARQUITETURA.md §10.4) ----------------------

export function storyboardMissing(project: ProjectRecord): string[] {
  const missing: string[] = [];
  const scenes = sortedScenes(project.scenes);
  if (scenes.length === 0) {
    missing.push('Adicione ao menos uma cena ao roteiro.');
    return missing;
  }
  let sum = 0;
  for (const scene of scenes) {
    const label = `Cena ${scene.order + 1}`;
    if (!scene.title.trim()) missing.push(`${label}: título vazio.`);
    if (!scene.action.trim()) missing.push(`${label}: ação (o que acontece na cena) vazia.`);
    if (!Number.isInteger(scene.durationSec) || scene.durationSec < 1 || scene.durationSec > 30) {
      missing.push(`${label}: duração deve ser um inteiro entre 1 e 30 s.`);
    } else {
      sum += scene.durationSec;
    }
  }
  if (sum <= 0 || sum > 180) missing.push(`Soma das durações (${sum}s) deve ficar entre 1 e 180 s.`);
  return missing;
}

export function keyframesMissing(project: ProjectRecord, hashes: ProjectHashes = computeProjectHashes(project)): string[] {
  const missing: string[] = [];
  if (!isGateApproved(project.gates.storyboard, hashes.storyboard)) {
    missing.push('Aprove o roteiro antes de aprovar os keyframes.');
    return missing;
  }
  for (const scene of sortedScenes(project.scenes)) {
    if (!scene.keyframeAssetId) missing.push(`Cena ${scene.order + 1} (${scene.title || 'sem título'}): keyframe ainda não gerado.`);
  }
  return missing;
}

export function finalMissing(
  project: ProjectRecord,
  options: { assetExists?: (assetId: string) => boolean } = {},
): string[] {
  const hashes = computeProjectHashes(project);
  const missing: string[] = [];
  if (!isGateApproved(project.gates.keyframes, hashes.keyframes)) {
    missing.push('Aprove os keyframes antes de aprovar o corte final.');
    return missing;
  }
  for (const scene of sortedScenes(project.scenes)) {
    const label = `Cena ${scene.order + 1} (${scene.title || 'sem título'})`;
    if (!scene.clipAssetId) missing.push(`${label}: clipe ainda não renderizado.`);
    else if (options.assetExists && !options.assetExists(scene.clipAssetId)) missing.push(`${label}: asset do clipe não existe.`);
    if (scene.qa.status === 'failed') missing.push(`${label}: QA reprovada — refaça a cena antes de aprovar o corte final.`);
  }
  if (!project.finalAssetId) missing.push('O vídeo final ainda não foi montado.');
  else if (options.assetExists && !options.assetExists(project.finalAssetId)) missing.push('O asset do vídeo final não existe.');
  return missing;
}

export const GATE_LABELS: Record<GateKey, string> = {
  storyboard: 'Roteiro',
  keyframes: 'Keyframes',
  final: 'Corte final',
};
