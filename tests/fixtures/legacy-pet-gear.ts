import type { SavedRoleRecord } from "../../server/crawler/types";
import {
  PET_GEAR_ACCOUNTING,
  petGearInventory,
  type PetGearPricingSnapshot,
} from "../../server/analysis/pet-gear-inventory";

export function skippedPetGearSnapshot(
  record: SavedRoleRecord,
  reason: string,
): PetGearPricingSnapshot {
  const inventory = petGearInventory(record);
  const searchedAt = new Date().toISOString();
  return {
    ...inventory,
    version: 1,
    provider: "browser",
    model: "fixture",
    searchedAt,
    queries: [],
    rawResponse: null,
    searchComplete: true,
    knownTotal: 0,
    total: null,
    accounting: PET_GEAR_ACCOUNTING,
    items: inventory.items.map((item) => {
      const skipReason = `所属宝宝“${item.petName}”已跳过（${reason}）；随身装备不再核验，市场售价未知`;
      return {
        ...item,
        status: "no_match",
        searchState: "skipped",
        searchStatus: "skipped",
        skippedWithPet: true,
        skipReason,
        reason: skipReason,
        issues: [...item.issues, skipReason],
        queriedAt: searchedAt,
      };
    }),
  };
}
