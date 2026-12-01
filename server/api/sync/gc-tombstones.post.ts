import { defineEventHandler } from 'h3';
import { runSyncHistoryGc } from '../../sync/gateway/history-gc';

export default defineEventHandler((event) => runSyncHistoryGc(event, 'gcTombstones'));
