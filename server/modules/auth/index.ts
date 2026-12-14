// authRoutes: used by the server entrypoint to mount public authentication endpoints.
export { authRoutes, configureAuthGuestHooks } from './auth.module.js';

// authenticateToken: used by the server entrypoint to protect authenticated API modules.
export {
  GUEST_INTERNAL_TOKEN_HEADER,
  authenticateToken,
  authenticateWebSocket,
  isAccountExpired,
  isGuestInstanceMode,
  requireAdmin,
  resolveUserFromToken,
  validateApiKey,
} from './auth.middleware.js';
