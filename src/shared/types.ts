/*
 * Shared domain + API types for Singapore Food Finder.
 * Imported (type-only) by the server, the browser client and the refresh
 * script, so the wire format has exactly one definition.
 */

export type Platform = 'instagram' | 'youtube' | 'tiktok' | 'article' | 'facebook';

export interface Mention {
  creator: string;
  platform: Platform;
  title: string;
  url: string;
  /** ISO date (yyyy-mm-dd) the source was published, when known, else null. */
  date: string | null;
  /**
   * ISO date (yyyy-mm-dd) this mention was added to the dataset — drives
   * "What's new". Distinct from `date` (source publish date). Optional
   * for older payloads; the refresh pipeline stamps it on attach, and
   * curated/weekly additions must stamp it too.
   */
  dateAdded?: string | null;
}

export type Region = 'Central' | 'East' | 'West' | 'North' | 'North-East';
export type PriceBand = '$' | '$$' | '$$$' | 'unknown';
export type HalalStatus = 'yes' | 'unknown';

export interface Place {
  id: string;
  name: string;
  dish: string;
  area: string;
  region: Region;
  address: string;
  lat: number;
  lng: number;
  priceBand: PriceBand;
  tags: string[];
  halal: HalalStatus;
  dateAdded: string;
  coordAccuracy: string;
  mentions: Mention[];
  matchKey: string;
}

export interface PlacesFile {
  places: Place[];
}

export interface Creator {
  name: string;
  blurb: string;
  url: string;
  instagram: string | null;
  youtube: string | null;
  youtubeChannelId: string | null;
  youtubeHandle: string | null;
  tiktok: string | null;
}

export interface CreatorsFile {
  creators: Creator[];
}

export interface FeedItem {
  creator: string;
  platform: Platform;
  title: string;
  url: string;
  date: string | null;
  summary: string;
}

export interface LatestFile {
  generatedAt?: string;
  items: FeedItem[];
}

/** Signed-in user as exposed to the browser (never tokens/secrets). */
export interface SessionUser {
  name: string;
  email: string;
  picture: string;
}

export interface ConfigResponse {
  authEnabled: boolean;
  previewMode: boolean;
  mapsApiKey: string | null;
  user: SessionUser | null;
}

export interface MeResponse {
  authEnabled: boolean;
  previewMode: boolean;
  user: SessionUser | null;
}

/* ---------- eaten check-offs ---------- */

export interface EatenEntry {
  date: string | null;
  rating: number | null;
  note: string;
  updatedAt: string | null;
  /** Tombstone: set when unchecked so stale devices cannot resurrect it. */
  deletedAt?: string;
}

export interface EatenDoc {
  version: 1;
  entries: Record<string, EatenEntry>;
}

/* ---------- leaderboard ---------- */

/** Stored server-side; keyed by a hash, never contains an email. */
export interface LeaderboardEntryStored {
  displayName: string;
  guest: boolean;
  eatenPlaceIds: string[];
  lastActiveAt: string | null;
  joinedAt: string;
  updatedAt: string;
}

export interface PublicLeaderboardEntry {
  rank: number;
  displayName: string;
  guest: boolean;
  eatenCount: number;
  totalPlaces: number;
  pct: number;
  lastActiveAt: string | null;
}

export interface PublicLeaderboardRecent {
  displayName: string;
  guest: boolean;
  eatenCount: number;
  lastActiveAt: string | null;
}

export interface PublicLeaderboard {
  totalPlaces: number;
  entries: PublicLeaderboardEntry[];
  recent: PublicLeaderboardRecent[];
  updatedAt: string;
}

export interface LeaderboardSyncRequest {
  displayName?: unknown;
  eatenPlaceIds?: unknown;
  lastActiveAt?: unknown;
  guestToken?: unknown;
}

export interface LeaderboardSyncResponse {
  ok: true;
  entry: {
    displayName: string;
    guest: boolean;
    eatenCount: number;
    totalPlaces: number;
    ignoredPlaceIds: number;
  };
  leaderboard: PublicLeaderboard;
}

export interface LeaderboardMeResponse {
  optedIn: boolean;
  guest?: boolean;
  displayName?: string;
  eatenCount?: number;
}

export interface ApiError {
  error: string;
  message?: string;
}

/** Narrowing helper for untrusted JSON boundaries. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
