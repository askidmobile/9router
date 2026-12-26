export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { initConsoleLogCapture } = await import("@/lib/consoleLogBuffer");
    initConsoleLogCapture();

    // Bundle the scheduler into the Node startup hook so idle standalone
    // servers refresh credentials even when no dashboard route is loaded.
    const { startBackgroundTokenRefresh } = await import("@/sse/services/backgroundTokenRefresh.js");
    startBackgroundTokenRefresh();

    // Server-only: lets capabilities.js read the synced catalog without pulling
    // node:fs into the dashboard's browser bundle.
    const { installCatalogSource } = await import("open-sse/providers/catalogOverride.js");
    await installCatalogSource();

    // Server-only: the caps a user declared for a custom model live in the
    // database; handed to capabilities.js the same way.
    const { installCustomCapsSource } = await import("open-sse/providers/customCapsOverride.js");
    await installCustomCapsSource();

    // Server-only: live CodeBuddy model metadata from /v3/config overlays the
    // static capabilities/levels tables; warm it in the background so chat
    // requests (which never hit /v1/models) see current limits too.
    const { installCodeBuddyMetadataSource } =
      await import("open-sse/providers/codebuddyMetadataOverride.js");
    installCodeBuddyMetadataSource();

    const { startModelCatalogSync, startProviderModelSync } = await import("@/lib/modelCatalog/sync.js");
    startModelCatalogSync();
    startProviderModelSync();

    // Prices and limits from each provider's own catalog (opt-in per provider).
    const { startProviderCatalogSync } = await import("@/lib/providerCatalog/sync.js");
    startProviderCatalogSync();

    const { startFreeProxySync } = await import("@/lib/network/freeProxies.js");
    startFreeProxySync();
  }
}
