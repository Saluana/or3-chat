import { defineEventHandler } from 'h3';
import { proPage } from '../../../admin/pro/releases';

export default defineEventHandler((event) => proPage(event, 'acquisitions'));
