# Bookings Controller Caching and Locking Strategy

The `$bookingsProductSearch` function in `controllers/bookings.js` implements a caching and locking strategy to optimize product searches, manage stale data, and prevent redundant plugin calls. This document outlines its core flow.

## Core Flow of `$bookingsProductSearch`

1.  **Initialization**:
    *   Retrieves user, application (`appKey`), and token details (including `hint`).
    *   Determines the specific plugin function to call for product search (e.g., `searchProducts` or `searchProductsForItinerary`).
    *   Injects the integration's configured `productSearchOmitServiceCodes` into the plugin payload so every caller for that token omits the same service codes. When the setting is empty, the request body is unchanged.
    *   Enables `pickupPointsRequired` for every product search when the integration's `productSearchPickupPointsRequired` setting is true. Otherwise, a caller may still request pickup points explicitly.
    *   Calculates a `cacheKey` based on `userId`, `hint`, and a static `operationId` (`bookingsProductSearch`). Changing the omit setting does not change the key; clear that integration's product-search cache and resync.
    *   Scheduled refreshes require the saved connection's `configuration.scheduledProductSyncEnabled` to be boolean `true`. Otherwise, returns the saved catalog with `scheduled_sync_disabled` and preserve/count metadata without calling the plugin or writing cache/status. A request-body flag cannot override the saved setting.
    *   Defines a lock key derived from this `cacheKey`:
        *   `pluginExecutionLockKey` (resolves to `${cacheKey}:lock`): Used to serialize direct calls to the plugin.
        *   `${pluginExecutionLockKey}:outcome`: Short-lived refresh metadata used by concurrent waiters.
    *   Fetches the current cache content (`initialActualCacheContent`) and its `lastUpdated` timestamp.
    *   Determines if the cache is stale (`isStaleByTTR`) based on the Time-To-Refresh (`ttr`) value from the token or plugin settings.
    *   Checks for a `doNotCallPluginForProducts` flag (from token or plugin settings) and whether a `pluginExecutionLockKey` is currently active.

2.  **Request Handling Logic (Simplified Order):**

    *   **Condition 1: `cacheOnly` is true**:
        *   Returns the current cache without calling the plugin. `cacheFound` distinguishes a cache miss from an intentionally cached empty catalog.

    *   **Condition 2: `doNotCallPluginForProducts` is true AND NOT `forceRefresh`**:
        *   If this flag is set and the request is not a forced refresh, the system serves data directly from the cache if available.
        *   If the cache is empty, it returns an empty product list.
        *   No plugin calls are made in this path.

    *   **Condition 3: `forceRefresh` is true**:
        *   This is the catalog refresh owner. The system fetches fresh data from the plugin.
        *   Ti2 rejects the request unless the host declared `weeklyProductCatalogSync: true` for the plugin. Manual audit reasons may override timing admission, but not catalog-completeness eligibility.
        *   An omitted `fullSyncTrigger` is treated as `manual`, and manual refreshes require a non-blank `admissionOverrideReason`. Weekly scheduler requests must explicitly send `fullSyncTrigger: scheduled`.
        *   Every force refresh (scheduled, manual or organic) is a full-catalog request and rejects `searchInput`, `optionId`, `productId`, `productName`, and `lastUpdatedFrom` selectors. `searchInput: "*"` is unscoped. Session `credentials` and `scheduledProductSyncEnabled` are control fields, not selectors; credentials are forwarded to the plugin. Ti2 sends forced organic refreshes itself from qualifying product searches (Condition 4) or successful NX session validation.
        *   The `fetchFromPluginAndCache` helper function is invoked. This function:
            *   Sets the `pluginExecutionLockKey` before calling the plugin to prevent other concurrent direct calls.
            *   Calls the plugin's product search method.
            *   If the plugin returns valid products, these are saved to the cache (both `cacheKey` for data and `${cacheKey}:lastUpdated` for timestamp).
            *   Nonempty partial results are merged into the cache by product and option ID, preserving existing products and options absent from the response. The saved catalog remains marked partial and does not advance the last complete success.
            *   Empty results retain an existing non-empty cache; empty partial results are never saved.
            *   Concurrent waiters return the same effective catalog and refresh outcome. If the wait expires while the leader is still active, the waiter returns the retained cache with `refresh_in_progress_cache_served`.
            *   Drops the `pluginExecutionLockKey` after completion.
        *   The response includes `catalogRefreshOutcome`, `cacheUpdated`, `cachePreserved`, and `cachedProductCount`. `catalogRefreshOutcome` is authoritative; background-job `success` only means the HTTP request completed and does not prove a terminal catalog write.

    *   **Condition 4: Cache Exists AND NOT `forceRefresh`**:
        *   If a plugin fetch is already running, serve the cache.
        *   Otherwise serve the cache (fresh or stale). The scheduler owns the routine `forceRefresh` catalog sync.
        *   Exception for TourPlan NX: when the search carries browser session `credentials` and the catalog is stale or expires within 7 days, Ti2 queues an organic refresh in the background (`requestOrganicCatalogRefresh`). It requires scheduled sync enabled, `weeklyProductCatalogSync`, no pending integration removal, a valid session from `validateToken`, and no attempt inside the retry window (15 minutes after a session failure, 6 hours otherwise). The job is the manual background API job with `forceRefresh: true` and `fullSyncTrigger: organic`; it never carries session cookies. The search never waits for it.
        *   When any refresh keeps the existing catalog (empty, partial without products, or suspicious shrink), Ti2 resets the expiry of the catalog and `lastUpdated` without changing the saved time.

    *   **Condition 5: No Cache Content AND NOT `forceRefresh` AND NOT `doNotCallPluginForProducts`**:
        *   Cache miss still fetches from the plugin so search can return products.
        *   It calls `fetchFromPluginAndCache` (which sets `pluginExecutionLockKey`, calls the plugin, caches results, and drops the lock) to get initial data.
        *   The (potentially filtered) results are returned to the client.

## NX session validation and catalog recovery

Successful NX `POST /{app}/{userId}/validate` with `sessionRequired: true` and
browser cookies also requests an organic refresh for a missing, partial, stale,
or nearly expired catalog. It uses the same sync opt-out, removal check, lock,
and retry window as the search trigger. Admission reads TTL and small sync
metadata rather than the catalog payload. The exact selected credential row
supplies the company and hint. Validation does not wait for admission, and
queue failure does not fail a successful login. The job uses a short-lived
company-scoped user token and the saved NX read session; it carries no cookies.
Configuration-only validation does not start a refresh. Cache-only lookups
continue to return without starting one.

## Catalog sync status (`productSyncStatus`)

`GET /products/{appKey}/{userId}/{hint}/sync-status` reads the `:sync-status` record (last save, last success, last attempt with its trigger) without calling the plugin. It also returns `catalogCache`, the saved catalog's remaining lifetime from the Redis TTL of the catalog key: `state` is `present` (with `ttlSeconds` and `expiresAt` in epoch milliseconds), `missing`, `no_expiry`, or `unavailable` when the TTL read fails. A failed TTL read does not fail the request. The backend's weekly catalog health digest reads this field.

## Locking Mechanisms Explained

1.  **`pluginExecutionLockKey` (derived from `${cacheKey}:lock`)**:
    *   **Purpose**: To prevent multiple simultaneous full-catalog calls to the external plugin. This is used during `forceRefresh` and first-time cache population. Scoped searches do not take this lock and do not save the canonical catalog. While a scoped search or itinerary search is calling the plugin it registers a deletion writer, and deletion waits for that writer before scanning supplier caches.
    *   **Behavior**:
        *   This lock is set by the `fetchFromPluginAndCache` helper function immediately before an unscoped call to the plugin's `searchProducts` (or equivalent) method. The caller rechecks that the integration credential still exists after acquiring the lock.
        *   It is configured with a TTL (e.g., 120 seconds) to ensure it automatically expires if the process holding the lock crashes or fails to release it.
        *   The lock is explicitly dropped by `fetchFromPluginAndCache` after the plugin call completes (whether successfully or with an error).
        *   Other parts of the main logic (e.g., in Condition 3) check for the presence of this lock (`hasPluginExecutionLock`). If active, it signals that a direct plugin data fetch is already in progress, prompting the current request to serve cache rather than initiating another direct plugin call.
