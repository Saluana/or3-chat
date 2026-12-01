import { testHistoryGcRoute } from './history-gc-contract';

testHistoryGcRoute('gc-tombstones', 'gcTombstones', 3, () => import('../gc-tombstones.post'));
