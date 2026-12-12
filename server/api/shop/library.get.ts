import { defineEventHandler } from 'h3';
import { shopRead } from '../../shop/route';
import { myPlugins } from '../../shop/service';

export default defineEventHandler(async (event) => myPlugins(event, await shopRead(event)));
