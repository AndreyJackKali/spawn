import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Partner } from './index.js';
export function nodeListener(portal: Pick<Partner, 'fetch'>, origin: string):
  (req: IncomingMessage, res: ServerResponse) => Promise<void>;
