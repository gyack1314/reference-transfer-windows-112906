// caltransfer 库入口：参考器移交、校准核验、窗口传播、排程与隔离。
export * from './time.mjs';
export { ScenarioError, normalizeScenario, loadScenario, loadScenarioSync } from './scenario.mjs';
export { driftUpperBound, referenceUncertainty, maxProfileBound, profileBound } from './drift.mjs';
export {
  assessPropagation,
  directionalCompatibility,
  stableOverlap,
  findQuarantineAt,
  REJECT,
} from './windows.mjs';
export {
  CalibrationManager,
  replayScenario,
} from './engine.mjs';
export {
  buildHandoverChain,
  findEarliestFeasibleTick,
  planAppointments,
  analyzeLateArrival,
  scenarioHorizon,
} from './schedule.mjs';
export {
  buildFullReport,
  formatHumanReport,
  runVariant,
  deriveLateParams,
} from './report.mjs';
