// Dimensões base por proporção do projeto (ARQUITETURA.md §8.3).
export interface Dimensions {
  width: number;
  height: number;
}

const BASE: Record<string, Dimensions> = {
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 720, height: 1280 },
  '1:1': { width: 960, height: 960 },
  '4:3': { width: 1024, height: 768 },
  '3:4': { width: 768, height: 1024 },
  '21:9': { width: 1344, height: 576 },
};

export function projectDimensions(aspectRatio: string): Dimensions {
  const found = BASE[aspectRatio];
  if (found) return { ...found };
  return { ...(BASE['16:9'] as Dimensions) };
}

export const PROJECT_ASPECT_RATIOS = Object.keys(BASE) as string[];
