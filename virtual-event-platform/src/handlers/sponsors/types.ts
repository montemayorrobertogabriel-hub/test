// src/handlers/sponsors/types.ts

export type SponsorStatus = "PENDING" | "APPROVED" | "ACTIVE" | "EXPIRED" | "CANCELLED";
export type PaymentStatus = "PENDING" | "PAID" | "REFUNDED";

export interface ContractTerms {
  duration: string;
  startDate: string;
  endDate: string;
  conditions: string[];
}

export interface Money {
  amount: number;
  currency: string;
}

export interface SponsorContract {
  contractId: string;
  sponsorId: string;
  signedAt?: string;
  signedBy?: string;
  terms: ContractTerms;
  value: Money;
  paymentStatus: PaymentStatus;
}

export interface Sponsor {
  sponsorId: string;
  organizationId: string;
  eventId: string;
  packageId: string;
  name: string;
  description?: string;
  logoUrl?: string;
  websiteUrl?: string;
  contactEmail: string;
  contract?: SponsorContract;
  status: SponsorStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSponsorInput {
  organizationId: string;
  packageId: string;
  name: string;
  description?: string;
  logoUrl?: string;
  websiteUrl?: string;
  contactEmail: string;
}

export interface CreateContractInput {
  terms: ContractTerms;
  value: Money;
  signedBy: string;
}

export const SPONSOR_TIERS = [
  "TITLE",
  "PLATINUM",
  "GOLD",
  "SILVER",
  "BRONZE",
  "MEDIA_PARTNER",
] as const;

export type SponsorTier = (typeof SPONSOR_TIERS)[number];

export const PLACEMENT_LOCATIONS = [
  "LOBBY_BANNER",
  "HALL_ENTRANCE",
  "SESSION_PRE_ROLL",
  "SESSION_OVERLAY",
  "EMAIL_HEADER",
  "MOBILE_SPLASH",
  "FOOTER",
  "SIDEBAR",
] as const;

export type PlacementLocation = (typeof PLACEMENT_LOCATIONS)[number];

export const PLACEMENT_TYPES = [
  "STATIC_IMAGE",
  "ANIMATED_GIF",
  "VIDEO",
  "INTERACTIVE_3D",
  "LOGO",
] as const;

export type PlacementType = (typeof PLACEMENT_TYPES)[number];

export interface Benefit {
  code: string;
  label: string;
  description?: string;
}

export interface PlacementAllocation {
  placementId: string;
  quantity: number;
}

export interface PlacementDefinition {
  placementId: string;
  eventId: string;
  name: string;
  location: PlacementLocation;
  type: PlacementType;
  dimensions?: string;
  specifications?: string;
  totalSlots: number;
  availableSlots: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePlacementRequest {
  eventId: string;
  name: string;
  location: PlacementLocation;
  type: PlacementType;
  dimensions?: string;
  specifications?: string;
  totalSlots: number;
}

export interface CreateSponsorPackageRequest {
  name: string;
  tier: SponsorTier;
  price: number;
  benefits?: Benefit[];
  placements?: PlacementAllocation[];
  availability: number;
}

export interface PurchasePackageRequest {
  sponsorId: string;
}
