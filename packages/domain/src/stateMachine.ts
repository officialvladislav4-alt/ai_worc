// Deterministic call lifecycle (spec §11). Lead state is a separate machine.
import type { CallState, LeadState } from "../../contracts/src/index.js";

const CALL: Record<CallState, CallState[]> = {
  NEW: ["ROUTING"],
  ROUTING: ["AI_ACTIVE", "BYPASSED", "HANDOFF"],
  AI_ACTIVE: ["QUALIFYING", "HANDOFF", "ABANDONED", "FAILED"],
  QUALIFYING: ["QUALIFYING", "LEAD_READY", "HANDOFF", "CALLBACK_PENDING", "ABANDONED", "FAILED"],
  LEAD_READY: ["REQUEST_PENDING", "COMPLETED", "CALLBACK_PENDING"],
  REQUEST_PENDING: ["COMPLETED", "CALLBACK_PENDING"],
  HANDOFF: ["COMPLETED", "CALLBACK_PENDING"],
  CALLBACK_PENDING: ["COMPLETED"],
  COMPLETED: [], ABANDONED: [], FAILED: [], BYPASSED: [],
};

const LEAD: Record<LeadState, LeadState[]> = {
  QUALIFIED: ["REQUEST_PENDING", "REVIEW_REQUIRED", "RESOLVED"],
  REVIEW_REQUIRED: ["QUALIFIED", "CALLBACK_PENDING", "RESOLVED"],
  REQUEST_PENDING: ["REQUEST_CREATED", "BOOKED", "RECONCILE", "SYNC_FAILED"],
  REQUEST_CREATED: ["RESOLVED"],
  BOOKED: ["RESOLVED"],
  RECONCILE: ["REQUEST_CREATED", "BOOKED", "SYNC_FAILED", "RESOLVED"],
  CALLBACK_PENDING: ["RESOLVED"],
  SYNC_FAILED: ["REQUEST_PENDING", "RESOLVED"],
  RESOLVED: [],
};

export const TERMINAL_CALL: CallState[] = ["COMPLETED", "ABANDONED", "FAILED", "BYPASSED"];

export class TransitionError extends Error {
  constructor(public from: string, public to: string) { super(`Invalid transition ${from} -> ${to}`); }
}

export function assertCallTransition(from: CallState, to: CallState) {
  if (!CALL[from].includes(to)) throw new TransitionError(from, to);
}
export function assertLeadTransition(from: LeadState, to: LeadState) {
  if (!LEAD[from].includes(to)) throw new TransitionError(from, to);
}
export const canLeadTransition = (from: LeadState, to: LeadState) => LEAD[from].includes(to);
