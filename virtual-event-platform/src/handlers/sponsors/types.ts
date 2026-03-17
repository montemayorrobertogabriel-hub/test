// src/handlers/sponsors/types.ts

export type SponsorStatus = 'PENDING' | 'APPROVED' | 'ACTIVE' | 'EXPIRED' | 'CANCELLED';
export type PaymentStatus = 'PENDING' | 'PAID' | 'REFUNDED';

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