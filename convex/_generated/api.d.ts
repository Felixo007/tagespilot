/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as account from "../account.js";
import type * as auth from "../auth.js";
import type * as backup from "../backup.js";
import type * as backupCrypto from "../backupCrypto.js";
import type * as backupPolicy from "../backupPolicy.js";
import type * as crons from "../crons.js";
import type * as dailyBackupPolicy from "../dailyBackupPolicy.js";
import type * as dailyBackups from "../dailyBackups.js";
import type * as devices from "../devices.js";
import type * as fullRefreshPolicy from "../fullRefreshPolicy.js";
import type * as history from "../history.js";
import type * as http from "../http.js";
import type * as mockUntis from "../mockUntis.js";
import type * as notifications from "../notifications.js";
import type * as passkeyPolicy from "../passkeyPolicy.js";
import type * as passkeyStore from "../passkeyStore.js";
import type * as passkeys from "../passkeys.js";
import type * as payloadDigest from "../payloadDigest.js";
import type * as planner from "../planner.js";
import type * as push from "../push.js";
import type * as pushDelivery from "../pushDelivery.js";
import type * as recurrence from "../recurrence.js";
import type * as recurrenceLogic from "../recurrenceLogic.js";
import type * as recurrencePolicy from "../recurrencePolicy.js";
import type * as retention from "../retention.js";
import type * as shared from "../shared.js";
import type * as sync from "../sync.js";
import type * as syncPolicy from "../syncPolicy.js";
import type * as tasks from "../tasks.js";
import type * as templatePolicy from "../templatePolicy.js";
import type * as templates from "../templates.js";
import type * as tombstonePolicy from "../tombstonePolicy.js";
import type * as untisAdapter from "../untisAdapter.js";
import type * as untisCapacityPolicy from "../untisCapacityPolicy.js";
import type * as untisStorage from "../untisStorage.js";
import type * as validators from "../validators.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  account: typeof account;
  auth: typeof auth;
  backup: typeof backup;
  backupCrypto: typeof backupCrypto;
  backupPolicy: typeof backupPolicy;
  crons: typeof crons;
  dailyBackupPolicy: typeof dailyBackupPolicy;
  dailyBackups: typeof dailyBackups;
  devices: typeof devices;
  fullRefreshPolicy: typeof fullRefreshPolicy;
  history: typeof history;
  http: typeof http;
  mockUntis: typeof mockUntis;
  notifications: typeof notifications;
  passkeyPolicy: typeof passkeyPolicy;
  passkeyStore: typeof passkeyStore;
  passkeys: typeof passkeys;
  payloadDigest: typeof payloadDigest;
  planner: typeof planner;
  push: typeof push;
  pushDelivery: typeof pushDelivery;
  recurrence: typeof recurrence;
  recurrenceLogic: typeof recurrenceLogic;
  recurrencePolicy: typeof recurrencePolicy;
  retention: typeof retention;
  shared: typeof shared;
  sync: typeof sync;
  syncPolicy: typeof syncPolicy;
  tasks: typeof tasks;
  templatePolicy: typeof templatePolicy;
  templates: typeof templates;
  tombstonePolicy: typeof tombstonePolicy;
  untisAdapter: typeof untisAdapter;
  untisCapacityPolicy: typeof untisCapacityPolicy;
  untisStorage: typeof untisStorage;
  validators: typeof validators;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
