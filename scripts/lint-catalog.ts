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
  if (!model.routes.some((route) => route.provider === 'mock' || route.provider === 'local')) {
    issues.push({ file: model.id, message: 'modelo sem rota de provider' });
  }
  if (model.routes.some((route) => route.provider === 'local')) {
    if (!model.install) issues.push({ file: model.id, message: 'rota local exige seção install (arquivos do modelo)' });
    if (!model.runtime) issues.push({ file: model.id, message: 'rota local exige seção runtime (pipeline do runtime local)' });
    if (model.licenseTier === 'non_commercial') {
      // permitido, só não é erro; modelos non_commercial entram como preview/aviso
    }
  }
  for (const param of model.params) {
    if (param.type === 'enum' && (!param.options || param.options.length === 0)) {
      issues.push({ file: model.id, message: `parâmetro enum "${param.name}" sem options` });
    }
  }
}

if (issues.length > 0) {
  console.error(`❌ Catálogo com ${issues.length} problema(s):`);
  for (const issue of issues) console.error(`  - ${issue.file}: ${issue.message}`);
  process.exit(1);
}

console.log(`✅ Catálogo ok — ${models.length} modelo(s): ${models.map((model) => model.id).join(', ')}`);
