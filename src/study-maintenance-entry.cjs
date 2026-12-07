const { runStudyMaintenance } = require('./server/study-maintenance.cjs')
const { version: sourceAppVersion } = require('./package.json')

module.exports = function maintainStudyData(argv) {
  const MigrationManager = require('./server/managers/MigrationManager.js')
  return runStudyMaintenance(argv, {
    sourceAppVersion,
    inspectMain: (path) => MigrationManager.inspect(path, sourceAppVersion, { checkIntegrity: true })
  })
}
