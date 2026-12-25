import { usageResponse } from "../../../../src/api/labUsage";
import type { ChemVaultLabBindings } from "../../../../src/db/bindings";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = async ({ request, env }) =>
  usageResponse(request, env, "subscription");
