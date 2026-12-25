/**
 * Versioned Open-Core Cloud Port Interface & NullCloudPort (B-10, Opus Rounds 3 & 4).
 *
 * Isolates all optional future hosted cloud endpoints behind a clean, versioned boundary:
 * - When `cloudBaseUrl` is `null` (the default for MIT `elo-drill`), `NullCloudPort` is used,
 *   making ZERO network requests and reporting all cloud capabilities as unavailable so the UI
 *   cleanly hides cloud-only actions without blocking offline practice.
 * - Even when an `HttpCloudPort` is explicitly configured, it NEVER performs network requests
 *   on construction and enforces client-side guardrails (non-shareable deck refusal, payload
 *   schema checks, HTTPS/localhost URL validation).
 */

import type { CommunityPoolMeta } from '../types/quiz';
import {
  CALIBRATION_BLOCK_FORMAT,
  CALIBRATION_BLOCK_VERSION,
  CALIBRATION_FORM_LENGTH,
  type CalibrationBlockV1,
} from './calibrationBlock';

export const CLOUD_PORT_API_VERSION = 1 as const;

export interface CloudCapabilities {
  readonly calibrationSubmit: boolean;
  readonly communityCatalogue: boolean;
  readonly deckPublish: boolean;
}

export type CloudErrorReason =
  | 'offline_null_port'
  | 'not_shareable'
  | 'invalid_payload'
  | 'network_error'
  | 'http_error'
  | 'invalid_response';

export type CloudResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly reason: CloudErrorReason;
      readonly status?: number;
      readonly message: string;
    };

export interface CalibrationSubmitAck {
  readonly accepted: boolean;
  readonly wave: string;
}

export interface DeckPublishAck {
  readonly publishedId: string;
}

/** Versioned open-core port between MIT `elo-drill` and optional hosted `elo-drill-cloud`. */
export interface CloudPort {
  readonly apiVersion: typeof CLOUD_PORT_API_VERSION;
  readonly baseUrl: string | null;
  isConfigured(): boolean;
  getCapabilities(): CloudCapabilities;
  submitCalibrationBlock(payload: CalibrationBlockV1): Promise<CloudResult<CalibrationSubmitAck>>;
  fetchCommunityCatalogue(): Promise<CloudResult<CommunityPoolMeta[]>>;
  publishDeckPack(pack: unknown, isPublishable: boolean): Promise<CloudResult<DeckPublishAck>>;
}

const OFFLINE_CAPABILITIES: CloudCapabilities = Object.freeze({
  calibrationSubmit: false,
  communityCatalogue: false,
  deckPublish: false,
});

/**
 * Default zero-network implementation used whenever `cloudBaseUrl` is `null`.
 * Guaranteed to make ZERO `fetch()` calls under all code paths.
 */
export class NullCloudPort implements CloudPort {
  readonly apiVersion = CLOUD_PORT_API_VERSION;
  readonly baseUrl = null;

  isConfigured(): boolean {
    return false;
  }

  getCapabilities(): CloudCapabilities {
    return OFFLINE_CAPABILITIES;
  }

  async submitCalibrationBlock(
    _payload: CalibrationBlockV1
  ): Promise<CloudResult<CalibrationSubmitAck>> {
    return {
      ok: false,
      reason: 'offline_null_port',
      message: 'Cloud endpoint is not configured (NullCloudPort); no network request was made.',
    };
  }

  async fetchCommunityCatalogue(): Promise<CloudResult<CommunityPoolMeta[]>> {
    return {
      ok: false,
      reason: 'offline_null_port',
      message: 'Cloud endpoint is not configured (NullCloudPort); no network request was made.',
    };
  }

  async publishDeckPack(
    _pack: unknown,
    isPublishable: boolean
  ): Promise<CloudResult<DeckPublishAck>> {
    if (!isPublishable) {
      return {
        ok: false,
        reason: 'not_shareable',
        message: 'Private or unpublishable decks cannot be published.',
      };
    }
    return {
      ok: false,
      reason: 'offline_null_port',
      message: 'Cloud endpoint is not configured (NullCloudPort); no network request was made.',
    };
  }
}

export function normalizeCloudBaseUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocalHttp) return null;
  if (parsed.username || parsed.password) return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export class HttpCloudPort implements CloudPort {
  readonly apiVersion = CLOUD_PORT_API_VERSION;
  readonly baseUrl: string;
  private readonly fetchFn?: typeof fetch;

  constructor(baseUrl: string, fetchImpl?: typeof fetch) {
    const normalized = normalizeCloudBaseUrl(baseUrl);
    if (!normalized) {
      throw new Error('Invalid cloudBaseUrl: must be https:// (or http://localhost) without credentials.');
    }
    this.baseUrl = normalized;
    this.fetchFn = fetchImpl;
  }

  isConfigured(): boolean {
    return true;
  }

  getCapabilities(): CloudCapabilities {
    return {
      calibrationSubmit: true,
      communityCatalogue: true,
      deckPublish: true,
    };
  }

  private getFetch(): typeof fetch {
    const fn = this.fetchFn ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      throw new Error('Fetch API is unavailable in this runtime.');
    }
    return fn;
  }

  async submitCalibrationBlock(
    payload: CalibrationBlockV1
  ): Promise<CloudResult<CalibrationSubmitAck>> {
    if (
      payload.format !== CALIBRATION_BLOCK_FORMAT ||
      payload.formatVersion !== CALIBRATION_BLOCK_VERSION ||
      payload.itemCount !== CALIBRATION_FORM_LENGTH ||
      payload.items.length !== CALIBRATION_FORM_LENGTH
    ) {
      return {
        ok: false,
        reason: 'invalid_payload',
        message: 'Calibration payload failed local schema check.',
      };
    }

    try {
      const res = await this.getFetch()(`${this.baseUrl}/v1/calibration/blocks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Elo-Drill-Api-Version': String(CLOUD_PORT_API_VERSION),
        },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        return {
          ok: false,
          reason: 'http_error',
          status: res.status,
          message: `Calibration collector returned HTTP ${res.status}.`,
        };
      }
      return {
        ok: true,
        data: { accepted: true, wave: payload.wave },
      };
    } catch (err) {
      return {
        ok: false,
        reason: 'network_error',
        message: err instanceof Error ? err.message : 'Network error submitting calibration block.',
      };
    }
  }

  async fetchCommunityCatalogue(): Promise<CloudResult<CommunityPoolMeta[]>> {
    try {
      const res = await this.getFetch()(`${this.baseUrl}/v1/catalogue/index.json`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'X-Elo-Drill-Api-Version': String(CLOUD_PORT_API_VERSION),
        },
      });
      if (!res.ok) {
        return {
          ok: false,
          reason: 'http_error',
          status: res.status,
          message: `Catalogue endpoint returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as unknown;
      if (!Array.isArray(data)) {
        return {
          ok: false,
          reason: 'invalid_response',
          message: 'Catalogue response must be an array.',
        };
      }
      return { ok: true, data: data as CommunityPoolMeta[] };
    } catch (err) {
      return {
        ok: false,
        reason: 'network_error',
        message: err instanceof Error ? err.message : 'Network error fetching catalogue.',
      };
    }
  }

  async publishDeckPack(
    pack: unknown,
    isPublishable: boolean
  ): Promise<CloudResult<DeckPublishAck>> {
    if (!isPublishable) {
      return {
        ok: false,
        reason: 'not_shareable',
        message: 'Refused to publish non-shareable or unpublishable deck pack.',
      };
    }
    try {
      const res = await this.getFetch()(`${this.baseUrl}/v1/decks/publish`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Elo-Drill-Api-Version': String(CLOUD_PORT_API_VERSION),
        },
        body: JSON.stringify(pack),
      });
      if (!res.ok) {
        return {
          ok: false,
          reason: 'http_error',
          status: res.status,
          message: `Deck publish endpoint returned HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as Record<string, unknown>;
      if (!data || typeof data.publishedId !== 'string') {
        return {
          ok: false,
          reason: 'invalid_response',
          message: 'Publish response missing publishedId.',
        };
      }
      return { ok: true, data: { publishedId: data.publishedId } };
    } catch (err) {
      return {
        ok: false,
        reason: 'network_error',
        message: err instanceof Error ? err.message : 'Network error publishing deck.',
      };
    }
  }
}

/** Factory returning `NullCloudPort` whenever `cloudBaseUrl` is null/empty. */
export function createCloudPort(
  cloudBaseUrl: string | null | undefined = null,
  fetchImpl?: typeof fetch
): CloudPort {
  const normalized = normalizeCloudBaseUrl(cloudBaseUrl);
  if (!normalized) return new NullCloudPort();
  return new HttpCloudPort(normalized, fetchImpl);
}

/** Default MIT open-core cloud port: strictly offline (`cloudBaseUrl = null`). */
export const DEFAULT_CLOUD_PORT: CloudPort = new NullCloudPort();
