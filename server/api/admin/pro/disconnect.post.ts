import { defineEventHandler } from 'h3';
import { connectionRoute } from '../../../admin/pro/route-support';

export default defineEventHandler((event) => connectionRoute(event, 'disconnect'));
