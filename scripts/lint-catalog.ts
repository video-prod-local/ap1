// Valida todos os YAMLs de catalog/models/*.yaml (usado por `npm run catalog:lint`).
// Também verifica se cada modelo tem ao menos uma rota e se os modos das rotas existem.
import { reloadCatalog, getModels, getCatalogIssues } from '../src/catalog/loader.ts';

reloadCatalog();
const models = getModels();
const issues = [...getCatalogIssues()];

for (const model of models) {
  const modeIds = new Set(model.modes.map((mode) => mode.id));
  for (const route of model.routes) {
    for (const modeId of Object.keys(route.modes)) {
      if (!modeIds.has(modeId)) {
        issues.push({ file: model.id, message: `rota ${route.provider} referencia modo inexistente "${modeId}"` });
      }
    }
  }
  if (!model.routes.some((route) => route.provider === 'mock' || route.provider === 'comfy')) {
    issues.push({ file: model.id, message: 'modelo sem rota de provider' });
  }
}

if (issues.length > 0) {
  console.error(`❌ Catálogo com ${issues.length} problema(s):`);
  for (const issue of issues) console.error(`  - ${issue.file}: ${issue.message}`);
  process.exit(1);
}

console.log(`✅ Catálogo ok — ${models.length} modelo(s): ${models.map((model) => model.id).join(', ')}`);
