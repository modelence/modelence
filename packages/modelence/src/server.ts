export { startApp, type AppOptions } from './app';
export type {
  AuthConfig,
  AuthOption,
  AuthRateLimitOverride,
  AuthRateLimitsConfig,
} from './app/authConfig';
export type { SecurityConfig } from './app/securityConfig';
export type { HstsConfig, ReferrerPolicy } from './app/securityHeaders';
export { Module } from './app/module';
export {
  RouteHandler,
  RouteParams,
  RouteResponse,
  RouteDefinition,
  RouteAuthOptions,
  HttpMethod,
} from './routes/types';
export { ObjectId } from 'mongodb';

export { createQuery } from './methods';
export { getCurrentMethodName } from './methods/currentMethod';

// Auth
export { usersCollection as dbUsers } from './auth/db';
export type { UserInfo, RoleDefinition } from './auth/types';
export { deleteUser, disableUser } from './auth/deleteUser';

//Auth Session
export {
  sessionsCollection as dbSessions,
  createSession,
  clearSessionUser,
  obtainSession,
  isSessionSaved,
  setSessionUser,
  invalidateAllUserSessions,
  setAuthTokenCookie,
} from './auth/session';

// Database
export { schema } from './data/types';
export { Store } from './data/store';

// Cron jobs
export { CronJobInputParams } from './cron/types';

// Rate limits
export type { RateLimitRule, RateLimitType } from './rate-limit/types';
export { consumeRateLimit } from './rate-limit/rules';

// Config
export { getConfig } from './config/server';
export type { ConfigType, ConfigSchema, ValueType } from './config/types';

export { getEnvironmentId } from './app/state';
export type { CloudBackendConnectResponse } from './app/backendApi';
export { ServerChannel } from './websocket/serverChannel';
export { authenticate } from './auth';
export { sendEmail } from './app/email';

export { LiveData } from './live-query';
export type {
  LiveDataConfig,
  LiveQueryPublish,
  LiveQueryCleanup,
  LiveQueryWatch,
} from './live-query';

// Files
export { getUploadUrl, deleteFile, downloadFile, getFileUrl, type FileVisibility } from './files';
