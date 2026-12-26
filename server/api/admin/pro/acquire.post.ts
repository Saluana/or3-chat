import { defineEventHandler } from 'h3';
import { acquire } from '../../../admin/pro/releases';

export default defineEventHandler(acquire);
