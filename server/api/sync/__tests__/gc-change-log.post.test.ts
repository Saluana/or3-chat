import { testHistoryGcRoute } from './history-gc-contract';

testHistoryGcRoute('gc-change-log', 'gcChangeLog', 8, () => import('../gc-change-log.post'));
