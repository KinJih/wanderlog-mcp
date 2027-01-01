// Adapted from ajivatthamaka/wanderlog-mcp commit ee69ae2 (MIT)
import type { Config } from "../config.js";
import {
  WanderlogAuthError,
  WanderlogError,
  WanderlogNetworkError,
  WanderlogNotFoundError,
} from "../errors.js";
import type {
  DistanceInfo,
  TripResources,
  Geo,
  GeoWithGoodGuides,
  GuidesForGeoResponse,
  LodgingSearchResponse,
  PlaceData,
  PlaceSuggestion,
  TripPlan,
  TripPlanSummary,
  User,
} from "../types.js";

type Envelope<T> = { success?: boolean } & T;

export const TRIP_REQUEST_TIMEOUT_MS = 10_000;

export class RestClient {
  constructor(private readonly config: Config) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en",
      Cookie: this.config.cookieHeader,
      Origin: this.config.baseUrl,
      Referer: `${this.config.baseUrl}/`,
      "User-Agent": this.config.userAgent,
      ...extra,
    };
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const url = `${this.config.baseUrl}${path}`;
    const init: Parameters<typeof fetch>[1] = {
      method,
      signal: opts.signal,
      headers: this.headers(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
    };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch {
      throw new WanderlogNetworkError(`Wanderlog ${method} request failed.`);
    }

    if (response.status === 401 || response.status === 403) {
      throw new WanderlogAuthError();
    }
    if (response.status === 404) {
      throw new WanderlogNotFoundError("Resource");
    }
    if (response.status >= 500) {
      throw new WanderlogError(
        `Wanderlog server error ${response.status} on ${method}`,
        "upstream_error",
        "This is a Wanderlog server issue; try again in a moment.",
      );
    }
    if (!response.ok) {
      throw new WanderlogError(
        `Unexpected response ${response.status} on ${method}`,
        "unexpected_status",
      );
    }

    try {
      return (await response.json()) as T;
    } catch {
      // JSON parser diagnostics can include excerpts of the private response.
      throw new WanderlogError("Invalid JSON in Wanderlog response.", "parse_error");
    }
  }

  async getUser(): Promise<User> {
    const env = await this.request<Envelope<{ user?: User }>>("GET", "/api/user");
    if (!env.user || typeof env.user.id !== "number") {
      throw new WanderlogAuthError("No user returned for current session — cookie may be invalid");
    }
    return env.user;
  }

  async listTrips(): Promise<TripPlanSummary[]> {
    const env = await this.request<
      Envelope<{
        ownTripPlans?: TripPlanSummary[];
        friendsTripPlans?: TripPlanSummary[];
        friendsPrivateSharedTripPlans?: TripPlanSummary[];
      }>
    >("GET", "/api/tripPlans/home");

    return [
      ...(env.ownTripPlans ?? []),
      ...(env.friendsPrivateSharedTripPlans ?? []),
      ...(env.friendsTripPlans ?? []),
    ];
  }

  async getTrip(tripKey: string): Promise<TripPlan> {
    const { tripPlan } = await this.getTripWithResources(tripKey);
    return tripPlan;
  }

  async getTripWithResources(tripKey: string): Promise<{ tripPlan: TripPlan; geos: Geo[] }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TRIP_REQUEST_TIMEOUT_MS);
    try {
      const env = await this.readTrip(tripKey, true, controller.signal);
      if (env.success === false || !env.tripPlan) {
        throw new WanderlogNotFoundError("Trip", tripKey);
      }
      return { tripPlan: env.tripPlan, geos: env.resources?.geos ?? [] };
    } catch (err) {
      if (controller.signal.aborted) {
        throw new WanderlogError(
          "Wanderlog trip request timed out.",
          "rest_timeout",
          "Try reading the trip again in a moment.",
        );
      }
      controller.abort();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private readTrip(tripKey: string, registerView: boolean, signal?: AbortSignal) {
    return this.request<Envelope<{ tripPlan?: TripPlan; resources?: TripResources }>>(
      "GET",
      `/api/tripPlans/${encodeURIComponent(tripKey)}?clientSchemaVersion=2${registerView ? "&registerView=true" : ""}`,
      { signal },
    );
  }

  // Resources only: unlike the cold trip load this does not register a view.
  async getTripResources(tripKey: string): Promise<TripResources> {
    const env = await this.readTrip(tripKey, false);
    if (env.success === false)
      throw new WanderlogError("Trip resources unavailable", "request_failed");
    return env.resources ?? {};
  }

  async getDistanceInfo(fromPlaceId: string, toPlaceId: string): Promise<DistanceInfo> {
    const data = JSON.stringify({ fromPlace: { id: fromPlaceId }, toPlace: { id: toPlaceId } });
    const env = await this.request<Envelope<{ data?: DistanceInfo }>>(
      "GET",
      `/api/directions/allDistanceInfoForPlace/v2?data=${encodeURIComponent(data)}`,
    );
    if (env.success === false) throw new WanderlogError("Directions unavailable", "request_failed");
    return env.data ?? {};
  }

  async searchPlacesAutocomplete(args: {
    input: string;
    sessionToken: string;
    location: { latitude: number; longitude: number };
    radius: number;
    language?: string;
  }): Promise<PlaceSuggestion[]> {
    const request = {
      input: args.input,
      sessiontoken: args.sessionToken,
      location: args.location,
      radius: args.radius,
      language: args.language ?? "en",
    };
    const qs = `request=${encodeURIComponent(JSON.stringify(request))}`;
    const env = await this.request<Envelope<{ data?: PlaceSuggestion[] }>>(
      "GET",
      `/api/placesAPI/autocomplete/v2?${qs}`,
    );
    // The endpoint mixes in entries with no place_id. Callers take the first
    // result, so one of those ahead of a real place became "Place not found".
    return (env.data ?? []).filter((p) => typeof p?.place_id === "string" && p.place_id.length > 0);
  }

  /**
   * Fetch Wanderlog-internal image keys for a place. The UI calls this before
   * inserting a place block and stores the returned keys on `block.imageKeys`.
   * Native apps (iOS/iPadOS) render images strictly from `imageKeys` — without
   * them, the block shows no thumbnail. Returns [] on failure so callers can
   * fall back to inserting the block without images.
   */
  async getPlacePhotos(place: PlaceData): Promise<string[]> {
    try {
      const env = await this.request<Envelope<{ data?: string[] }>>(
        "POST",
        `/api/placePhotos/${encodeURIComponent(place.place_id)}`,
        { body: { place } },
      );
      return Array.isArray(env.data) ? env.data : [];
    } catch {
      return [];
    }
  }

  async getPlaceDetails(placeId: string, language = "en"): Promise<PlaceData> {
    const env = await this.request<Envelope<{ data?: PlaceData }>>(
      "GET",
      `/api/placesAPI/getPlaceDetails/v2?placeId=${encodeURIComponent(placeId)}&language=${language}`,
    );
    if (!env.data) {
      throw new WanderlogNotFoundError("Place", placeId);
    }
    return env.data;
  }

  async geoAutocomplete(query: string): Promise<
    Array<{
      id: number;
      name: string;
      countryName?: string;
      stateName?: string;
      latitude: number;
      longitude: number;
      popularity?: number;
      bounds?: [number, number, number, number];
    }>
  > {
    const env = await this.request<
      Envelope<{
        data?: Array<{
          id: number;
          name: string;
          countryName?: string;
          stateName?: string;
          latitude: number;
          longitude: number;
          popularity?: number;
          bounds?: [number, number, number, number];
        }>;
      }>
    >("GET", `/api/geo/autocomplete/${encodeURIComponent(query)}`);
    return env.data ?? [];
  }

  async listGoodGuides(): Promise<GeoWithGoodGuides[]> {
    const env = await this.request<Envelope<{ data?: GeoWithGoodGuides[] }>>(
      "GET",
      "/api/geo/geosWithGoodGuides",
    );
    return env.data ?? [];
  }

  async getGuidesForGeo(geoId: number): Promise<GuidesForGeoResponse> {
    const env = await this.request<
      Envelope<{ data?: { geoWithGoodGuides?: GuidesForGeoResponse } }>
    >("GET", `/api/tripPlans/browse/guides/${encodeURIComponent(String(geoId))}`);
    const data = env.data?.geoWithGoodGuides;
    if (!data) {
      throw new WanderlogNotFoundError("Guides", String(geoId));
    }
    return data;
  }

  async getGuideContent(viewKey: string): Promise<TripPlan> {
    try {
      const env = await this.request<Envelope<{ tripPlan?: TripPlan }>>(
        "GET",
        `/api/tripPlans/${encodeURIComponent(viewKey)}?clientSchemaVersion=2`,
      );
      if (!env.tripPlan) {
        throw new WanderlogNotFoundError("Guide", viewKey);
      }
      return env.tripPlan;
    } catch (err) {
      if (err instanceof WanderlogNotFoundError) {
        throw new WanderlogNotFoundError("Guide", viewKey);
      }
      throw err;
    }
  }

  async getGeo(geoId: number): Promise<{
    id: number;
    name: string;
    countryName?: string;
    bounds?: [number, number, number, number];
  }> {
    const env = await this.request<
      Envelope<{
        data?: {
          id: number;
          name: string;
          countryName?: string;
          bounds?: [number, number, number, number];
        };
      }>
    >("GET", `/api/geo/${encodeURIComponent(String(geoId))}/clientGeo`);
    if (!env.data) {
      throw new WanderlogNotFoundError("Geo", String(geoId));
    }
    return env.data;
  }

  async searchLodgings(args: {
    geoId: number;
    bounds: [number, number, number, number];
    startDate: string;
    endDate: string;
    adultCount: number;
    roomCount: number;
    childrenAges: number[];
    sortBy: "ratings" | "price_low_to_high" | "price_high_to_low" | "deals";
    filters?: {
      priceRange?: [number, number] | null;
      hotelClasses?: number[] | null;
      minGuestRating?: number | null;
      propertyTypes?: {
        lodgingTypes?: string[] | null;
        accommodationTypes?: string[] | null;
      };
      hotelOrVacationRental?: "hotel" | "rental" | "both";
      amenities?: string[] | null;
      minBedsInRoom?: number | null;
      propertyName?: string;
      vacationRentalFilters?: { amenities?: string[] };
    };
    sources?: string[];
  }): Promise<LodgingSearchResponse> {
    const body = {
      geoId: args.geoId,
      bounds: args.bounds,
      dates: { startDate: args.startDate, endDate: args.endDate },
      guests: {
        adultCount: args.adultCount,
        roomCount: args.roomCount,
        childrenAges: args.childrenAges,
      },
      sortBy: args.sortBy,
      filters: {
        priceRange: args.filters?.priceRange ?? null,
        hotelClasses: args.filters?.hotelClasses ?? null,
        minGuestRating: args.filters?.minGuestRating ?? null,
        propertyTypes: {
          lodgingTypes: args.filters?.propertyTypes?.lodgingTypes ?? null,
          accommodationTypes: args.filters?.propertyTypes?.accommodationTypes ?? null,
        },
        hotelOrVacationRental: args.filters?.hotelOrVacationRental ?? "both",
        amenities: args.filters?.amenities ?? null,
        minBedsInRoom: args.filters?.minBedsInRoom ?? null,
        propertyName: args.filters?.propertyName ?? "",
        vacationRentalFilters: {
          amenities: args.filters?.vacationRentalFilters?.amenities ?? [],
        },
      },
      sources: args.sources ?? ["airbnb", "expedia", "google", "kayak"],
    };
    const env = await this.request<Envelope<{ data?: LodgingSearchResponse }>>(
      "POST",
      "/api/lodging/searchLodgings",
      { body },
    );
    return env.data ?? { isComplete: true, offers: [] };
  }

  async createTrip(args: {
    geoIds: number[];
    startDate: string;
    endDate: string;
    title?: string | null;
    privacy?: "private" | "friends" | "public";
  }): Promise<{ key: string; viewKey: string; id: number; title: string }> {
    const env = await this.request<
      Envelope<{
        data?: { key: string; viewKey: string; id: number; title: string };
      }>
    >("POST", "/api/tripPlans", {
      body: {
        geoIds: args.geoIds,
        initialMapsPlaceIds: [],
        initialEmailId: null,
        type: "plan",
        startDate: args.startDate,
        endDate: args.endDate,
        privacy: args.privacy ?? "private",
        isMapEmbed: false,
        title: args.title ?? null,
        language: "en",
      },
    });
    if (
      env?.success !== true ||
      typeof env.data?.key !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(env.data.key) ||
      !Number.isSafeInteger(env.data.id)
    ) {
      throw new WanderlogError(
        "Trip creation was not confirmed. Check your trip list before retrying.",
        "create_failed",
      );
    }
    return env.data;
  }

  async setCurrencyPreference(currency: string): Promise<void> {
    await this.request<Envelope<unknown>>("POST", "/api/sessionStore", {
      body: { key: "currencyPreference", value: currency },
    });
  }

  // Collaboration endpoints adapted from ajivatthamaka/wanderlog-mcp 5a43e2e (MIT).
  private async collaboration<T>(
    tripKey: string,
    method: "GET" | "POST" | "DELETE",
    action: string,
    body?: unknown,
  ) {
    const result = await this.request<Envelope<{ data?: T }>>(
      method,
      `/api/tripPlans/${encodeURIComponent(tripKey)}/${action}`,
      { body },
    );
    if (result.success !== true)
      throw new WanderlogError(
        "Wanderlog did not confirm the collaboration request.",
        "collaboration_unverified",
      );
    return result.data;
  }

  async listInvites(tripKey: string) {
    const data = await this.collaboration<unknown[]>(tripKey, "GET", "invites");
    if (!Array.isArray(data))
      throw new WanderlogError("Could not verify pending invites.", "invites_unverified");
    return data;
  }
  async inviteEditor(tripKey: string, email: string, message: string) {
    await this.collaboration(tripKey, "POST", "invite", {
      invitees: [{ type: "email", email }],
      message,
    });
  }
  async removeCollaborator(tripKey: string, userId: number) {
    await this.collaboration(tripKey, "DELETE", "collaborator", { userId });
  }
  async createViewKey(tripKey: string, showNotes: boolean, showReservations: boolean) {
    const key = await this.collaboration<string>(tripKey, "POST", "shareKey", {
      permissions: { showNotes, showReservations },
    });
    if (typeof key !== "string" || !/^[a-zA-Z0-9_-]+$/.test(key) || key === tripKey)
      throw new WanderlogError(
        "Wanderlog did not return a separate view link.",
        "invalid_view_key",
      );
    return key;
  }

  // Copy endpoint documented by ajivatthamaka/wanderlog-mcp commit 5a43e2e (MIT).
  async copyTrip(tripKey: string) {
    const env = await this.request<Envelope<{ data?: { key: string; id: number; title: string } }>>(
      "POST",
      `/api/tripPlans/copy/${encodeURIComponent(tripKey)}`,
      { body: {} },
    );
    if (
      env.success !== true ||
      typeof env.data?.key !== "string" ||
      !/^[a-zA-Z0-9_-]+$/.test(env.data.key) ||
      env.data.key === tripKey ||
      !Number.isSafeInteger(env.data.id)
    ) {
      throw new WanderlogError(
        "Wanderlog did not confirm a separate copy. Check your trip list before retrying.",
        "copy_unverified",
      );
    }
    return env.data;
  }

  async deleteTrip(tripKey: string): Promise<void> {
    const result = await this.request<Envelope<{}>>(
      "DELETE",
      `/api/tripPlans/${encodeURIComponent(tripKey)}`,
    );
    if (result.success === false)
      throw new WanderlogError("Trip deletion failed.", "delete_failed");
  }
}
