/*
 * Cross-file globals for the classic-script client.
 *
 * The four client files (theme/app/eaten/leaderboard) are loaded as plain
 * <script> tags, in that order, and communicate through a few window
 * properties. Shared domain types are imported (type-only) here and
 * re-declared globally, so the client files need no imports at all:
 * a top-level `import type` in a client file would make it a module
 * and tsc would emit `export {};`, a SyntaxError in a classic script.
 * Google Maps and Leaflet are loaded lazily at runtime (see app.ts), so
 * their APIs are described with minimal structural types covering exactly
 * the surface app.ts uses — no `any`, no @types packages.
 */

import type {
  ConfigResponse as SharedConfigResponse,
  Creator as SharedCreator,
  EatenDoc as SharedEatenDoc,
  EatenEntry as SharedEatenEntry,
  FeedItem as SharedFeedItem,
  HalalStatus as SharedHalalStatus,
  Mention as SharedMention,
  Place as SharedPlace,
  Platform as SharedPlatform,
  PriceBand as SharedPriceBand,
  PublicLeaderboard as SharedPublicLeaderboard,
  PublicLeaderboardEntry as SharedPublicLeaderboardEntry,
  PublicLeaderboardRecent as SharedPublicLeaderboardRecent,
  Region as SharedRegion,
  SessionUser as SharedSessionUser,
} from '../shared/types.js';

declare global {
  /* Shared domain/API types, available to every client script. */
  type ConfigResponse = SharedConfigResponse;
  type Creator = SharedCreator;
  type EatenDoc = SharedEatenDoc;
  type EatenEntry = SharedEatenEntry;
  type FeedItem = SharedFeedItem;
  type HalalStatus = SharedHalalStatus;
  type Mention = SharedMention;
  type Place = SharedPlace;
  type Platform = SharedPlatform;
  type PriceBand = SharedPriceBand;
  type PublicLeaderboard = SharedPublicLeaderboard;
  type PublicLeaderboardEntry = SharedPublicLeaderboardEntry;
  type PublicLeaderboardRecent = SharedPublicLeaderboardRecent;
  type Region = SharedRegion;
  type SessionUser = SharedSessionUser;

  /* ---------- app <-> eaten / theme hooks ---------- */

  interface SFFEatenApi {
    matches(id: string): boolean;
    refresh(): void;
  }

  interface SFFThemeApi {
    apply(theme: string | null, save: boolean): string;
    current(): string | null;
  }

  /* ---------- Google Maps (lazily loaded, see app.ts initMap) ---------- */

  interface SFFLatLng {
    lat: number;
    lng: number;
  }

  interface SFFGoogleMap {
    panTo(position: SFFLatLng): void;
    setZoom(zoom: number): void;
    getZoom(): number;
  }

  interface SFFGoogleMarkerIcon {
    path: number;
    scale: number;
    fillColor: string;
    fillOpacity: number;
    strokeColor: string;
    strokeWeight: number;
  }

  interface SFFGoogleMarkerOptions {
    position: SFFLatLng;
    map: SFFGoogleMap;
    title: string;
    icon?: SFFGoogleMarkerIcon;
  }

  interface SFFGoogleMarker {
    setMap(map: SFFGoogleMap | null): void;
    setPosition(position: SFFLatLng): void;
    addListener(eventName: string, handler: () => void): void;
  }

  interface SFFGoogleInfoWindow {
    close(): void;
  }

  interface SFFGoogleMapsApi {
    Map: new (
      element: Element,
      options: {
        center: SFFLatLng;
        zoom: number;
        mapTypeControl: boolean;
        streetViewControl: boolean;
      },
    ) => SFFGoogleMap;
    Marker: new (options: SFFGoogleMarkerOptions) => SFFGoogleMarker;
    InfoWindow: new () => SFFGoogleInfoWindow;
    SymbolPath: { CIRCLE: number };
    event: { trigger(instance: object, eventName: string): void };
  }

  interface SFFGoogleGlobal {
    maps: SFFGoogleMapsApi;
  }

  /* ---------- Leaflet (lazily loaded fallback, see app.ts loadLeaflet) ---------- */

  type SFFLeafletLatLng = [number, number];

  interface SFFLeafletMap {
    setView(center: SFFLeafletLatLng, zoom: number): SFFLeafletMap;
    getZoom(): number;
    invalidateSize(): void;
  }

  interface SFFLeafletMarker {
    addTo(map: SFFLeafletMap): SFFLeafletMarker;
    bindTooltip(content: string): SFFLeafletMarker;
    on(eventName: string, handler: () => void): SFFLeafletMarker;
    setLatLng(center: SFFLeafletLatLng): void;
    remove(): void;
  }

  interface SFFLeafletTileLayer {
    addTo(map: SFFLeafletMap): SFFLeafletTileLayer;
  }

  interface SFFLeafletGlobal {
    map(elementId: string): SFFLeafletMap;
    tileLayer(urlTemplate: string, options: { attribution: string; maxZoom: number }): SFFLeafletTileLayer;
    marker(center: SFFLeafletLatLng): SFFLeafletMarker;
    circleMarker(
      center: SFFLeafletLatLng,
      options: {
        radius: number;
        color: string;
        weight: number;
        fillColor: string;
        fillOpacity: number;
      },
    ): SFFLeafletMarker;
  }

  interface Window {
    SFFEaten?: SFFEatenApi;
    SFFOpenDetail?: (id: string) => void;
    SFFTheme?: SFFThemeApi;
    google?: SFFGoogleGlobal;
    L?: SFFLeafletGlobal;
  }

  /* Bare globals provided by the lazily loaded map libraries. */
  const google: SFFGoogleGlobal;
  const L: SFFLeafletGlobal;

  /*
   * Node unit-test guard in eaten.ts / leaderboard.ts: under Node the pure
   * helpers are exported via module.exports; in the browser `module` is
   * undefined and the guard is inert. Declared (not imported) so the
   * emitted classic script keeps the exact runtime check.
   */
  const module: { exports: unknown } | undefined;
}
