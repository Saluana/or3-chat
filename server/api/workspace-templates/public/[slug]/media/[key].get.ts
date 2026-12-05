import { defineEventHandler, getRouterParam } from 'h3';
import { serveMedia } from '../../../../../workspace-templates/public-media';
export default defineEventHandler(event => serveMedia(event, getRouterParam(event, 'key')));
