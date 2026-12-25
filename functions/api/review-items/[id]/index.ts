import { reviewItem } from "../../../../src/api/reviewActions";
import type { ChemVaultLabBindings } from "../../../../src/db/bindings";

export const onRequestGet: PagesFunction<ChemVaultLabBindings> = ({ request, env, params }) =>
  reviewItem(request, env, String(params.id || ""));

export const onRequestPatch = onRequestGet;
