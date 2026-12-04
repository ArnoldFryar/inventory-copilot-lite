'use strict';

// ---------------------------------------------------------------------------
// optionalUser — resolve the signed-in user when a Bearer token is present.
//
// Upload endpoints accept anonymous requests, but when a token is supplied it
// must be valid: a stale session returns { expired: true } so the caller can
// answer 401 instead of silently treating the request as anonymous.
// ---------------------------------------------------------------------------

const { verifyToken } = require('../../supabaseClient');

async function optionalUser(req) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
  if (!token) return { user: null, expired: false };
  const { user } = await verifyToken(token);
  return user ? { user, expired: false } : { user: null, expired: true };
}

module.exports = { optionalUser };
