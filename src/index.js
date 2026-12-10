import { handleRequest } from './handler.js';
import { jsonError } from './relay.js';

export { handleRequest } from './handler.js';

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch {
      console.error(JSON.stringify({ level: 'error', msg: 'unhandled' }));
      return jsonError(500, 'internal_error', 'Relay failed to handle the request.');
    }
  },
};
