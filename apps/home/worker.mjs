import worker from './.open-next/worker.js';
import { scopePersonCookie } from './src/lib/person-cookie.mjs';

export * from './.open-next/worker.js';
export default {
  ...worker,
  fetch(request, env, ctx) {
    return worker.fetch(scopePersonCookie(request), env, ctx);
  },
};
