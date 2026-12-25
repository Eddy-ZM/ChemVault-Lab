import { normalize } from "../../../../../../src/api/reviewActions";
import type { ChemVaultLabBindings } from "../../../../../../src/db/bindings";

export const onRequestPost: PagesFunction<ChemVaultLabBindings> = ({ request, env, params }) =>
  normalize(request, env, String(params.id || ""), String(params.type || ""));
