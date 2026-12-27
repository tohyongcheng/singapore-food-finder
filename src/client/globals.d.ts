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
    isEaten(id: string): boolean;
    toggle(id: string): void;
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

  interface SFFGoogleLatLngBounds {
    extend(position: SFFLatLng): void;
    isEmpty(): boolean;
  }

  interface SFFGoogleMap {
    panTo(position: SFFLatLng): void;
    setZoom(zoom: number): void;
    getZoom(): number;
    fitBounds(bounds: SFFGoogleLatLngBounds, padding?: number): void;
    addListener(eventName: string, handler: () => void): void;
  }

  interface SFFGoogleSize {
    width: number;
    height: number;
  }
  interface SFFGooglePoint {
    x: number;
    y: number;
  }

  /* Symbol icon (user dot) or SVG data-URI pin icon. */
  interface SFFGoogleMarkerIcon {
    path?: number;
    scale?: number;
    fillColor?: string;
    fillOpacity?: number;
    strokeColor?: string;
    strokeWeight?: number;
    url?: string;
    scaledSize?: SFFGoogleSize;
    anchor?: SFFGooglePoint;
    labelOrigin?: SFFGooglePoint;
  }

  interface SFFGoogleMarkerLabel {
    text: string;
    color: string;
    fontSize: string;
    fontWeight: string;
  }

  interface SFFGoogleMarkerOptions {
    position: SFFLatLng;
    map: SFFGoogleMap;
    title: string;
    icon?: SFFGoogleMarkerIcon;
    label?: SFFGoogleMarkerLabel;
    zIndex?: number;
  }

  interface SFFGoogleMarker {
    setMap(map: SFFGoogleMap | null): void;
    setPosition(position: SFFLatLng): void;
    setIcon(icon: SFFGoogleMarkerIcon): void;
    setLabel(label: SFFGoogleMarkerLabel | null): void;
    setZIndex(zIndex: number): void;
    addListener(eventName: string, handler: () => void): void;
  }

  interface SFFGoogleInfoWindow {
    close(): void;
    setContent(content: string): void;
    open(options: { map: SFFGoogleMap; anchor: SFFGoogleMarker }): void;
  }

  interface SFFGoogleCircle {
    setMap(map: SFFGoogleMap | null): void;
    setCenter(position: SFFLatLng): void;
    setRadius(radiusMeters: number): void;
  }

  interface SFFGoogleMapStyleRule {
    featureType?: string;
    elementType?: string;
    stylers: Record<string, string | number>[];
  }

  interface SFFGoogleMapsApi {
    Map: new (
      element: Element,
      options: {
        center: SFFLatLng;
        zoom: number;
        mapTypeControl: boolean;
        streetViewControl: boolean;
        fullscreenControl: boolean;
        gestureHandling: string;
        clickableIcons: boolean;
        styles: SFFGoogleMapStyleRule[];
      },
    ) => SFFGoogleMap;
    Marker: new (options: SFFGoogleMarkerOptions) => SFFGoogleMarker;
    InfoWindow: new () => SFFGoogleInfoWindow;
    LatLngBounds: new () => SFFGoogleLatLngBounds;
    Size: new (width: number, height: number) => SFFGoogleSize;
    Point: new (x: number, y: number) => SFFGooglePoint;
    Circle: new (options: {
      map: SFFGoogleMap;
      center: SFFLatLng;
      radius: number;
      strokeColor: string;
      strokeOpacity: number;
      strokeWeight: number;
      fillColor: string;
      fillOpacity: number;
      clickable: boolean;
    }) => SFFGoogleCircle;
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
    fitBounds(bounds: SFFLeafletLatLng[], options?: { padding: SFFLeafletLatLng; maxZoom: number }): void;
    panTo(center: SFFLeafletLatLng): void;
    on(eventName: string, handler: () => void): void;
  }

  interface SFFLeafletDivIcon {
    options: Record<string, unknown>;
  }

  interface SFFLeafletMarker {
    addTo(map: SFFLeafletMap): SFFLeafletMarker;
    bindTooltip(content: string): SFFLeafletMarker;
    on(eventName: string, handler: () => void): SFFLeafletMarker;
    setLatLng(center: SFFLeafletLatLng): void;
    setIcon(icon: SFFLeafletDivIcon): void;
    setZIndexOffset(offset: number): void;
    remove(): void;
  }

  interface SFFLeafletCircle {
    addTo(map: SFFLeafletMap): SFFLeafletCircle;
    setLatLng(center: SFFLeafletLatLng): void;
    setRadius(radiusMeters: number): void;
    remove(): void;
  }

  interface SFFLeafletTileLayer {
    addTo(map: SFFLeafletMap): SFFLeafletTileLayer;
  }

  interface SFFLeafletGlobal {
    map(elementId: string): SFFLeafletMap;
    tileLayer(urlTemplate: string, options: { attribution: string; maxZoom: number }): SFFLeafletTileLayer;
    marker(
      center: SFFLeafletLatLng,
      options?: { icon?: SFFLeafletDivIcon; title?: string; zIndexOffset?: number },
    ): SFFLeafletMarker;
    divIcon(options: {
      className: string;
      html: string;
      iconSize: SFFLeafletLatLng;
      iconAnchor: SFFLeafletLatLng;
    }): SFFLeafletDivIcon;
    circle(
      center: SFFLeafletLatLng,
      options: {
        radius: number;
        color: string;
        weight: number;
        fillColor: string;
        fillOpacity: number;
        interactive: boolean;
      },
    ): SFFLeafletCircle;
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
