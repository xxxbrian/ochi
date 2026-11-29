const { createViewerHarness } = require('./viewer-fixture.cjs');
const { testI18n } = require('./i18n.cjs');

module.exports = createViewerHarness(require('typescript'), testI18n.importFor);
