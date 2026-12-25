import type { Fields, NormalizedRecord, RecordType } from "./reviewItems";

const names: Record<string, string> = {
  etoh: "ethanol", meoh: "methanol", dcm: "dichloromethane", ch2cl2: "dichloromethane",
  thf: "tetrahydrofuran", dmf: "N,N-dimethylformamide", dmso: "dimethyl sulfoxide",
  etoac: "ethyl acetate", hcl: "hydrochloric acid", naoh: "sodium hydroxide", koh: "potassium hydroxide",
  na2so4: "sodium sulfate", mgso4: "magnesium sulfate", naocl: "sodium hypochlorite",
};
const roles: Record<string, string> = {
  substrate: "reactant", "starting material": "reactant", reactants: "reactant", oxidant: "reagent",
  "reducing agent": "reagent", solvents: "solvent",
};
const units: Record<string, string> = {
  minute: "min", minutes: "min", mins: "min", hour: "h", hours: "h", hrs: "h", hr: "h",
  seconds: "s", second: "s", sec: "s", percent: "%", molar: "M", millimolar: "mM",
  celsius: "°C", "deg c": "°C", "deg. c": "°C", "degree c": "°C", "°c": "°C", c: "°C", kelvin: "K",
  ml: "mL", l: "L", ul: "µL", μl: "µL", ug: "µg", umol: "µmol", "mol/l": "mol/L",
};
const methods: Record<string, string> = {
  "h nmr": "1H NMR", "h-nmr": "1H NMR", "proton nmr": "1H NMR", "1h nmr": "1H NMR", "1hnmr": "1H NMR",
  "c nmr": "13C NMR", "13c nmr": "13C NMR", "13cnmr": "13C NMR", "c-nmr": "13C NMR", cnmr: "13C NMR",
  "carbon nmr": "13C NMR", "carbon-nmr": "13C NMR", ir: "IR", infrared: "IR", "uv-vis": "UV-vis",
  "uv vis": "UV-vis", uvvisible: "UV-vis", uvvis: "UV-vis", "mass spectrometry": "MS",
  "high resolution mass spectrometry": "HRMS", "liquid chromatography": "HPLC", hplc: "HPLC",
  "hplc retention": "HPLC", "gas chromatography mass spectrometry": "GCMS", "melting point": "melting_point",
  "boiling point": "boiling_point", "retention time": "retention_time", "hplc retention time": "HPLC",
};

function clean(value: string | null | undefined) {
  return value == null ? null : String(value).trim().replace(/\s+/g, " ") || null;
}

function canonical(mapping: Record<string, string>, input: string | null) {
  const value = clean(input);
  if (!value) return null;
  const key = value.toLowerCase();
  return Object.hasOwn(mapping, key) ? mapping[key] : value;
}

function condition(value: string | null, expected: string[], warnings: string[]) {
  if (!value) return null;
  const match = clean(value)?.match(/^([+-]?\d+(?:\.\d+)?(?:\s*[-–]\s*[+-]?\d+(?:\.\d+)?)?)\s*([a-z°. ]+)$/i);
  const unit = canonical(units, match?.[2] ?? null);
  if (!match || !unit || !expected.includes(unit)) {
    warnings.push("Check the condition and its unit (" + value + ").");
    return null;
  }
  return match[1] + " " + unit;
}

function numeric(value: string | null, warnings: string[]) {
  const text = clean(value)?.replace(/[−–]/g, "-") || null;
  if (!text) return null;
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:\s*(?:-|to|±)\s*[+-]?\d+(?:\.\d+)?)?$/i.test(text)) return text;
  warnings.push("Check the numeric value or range.");
  return null;
}

function fieldsFor(type: RecordType, raw: Fields, warnings: string[]): Fields {
  if (type === "chemical_entity") {
    const name = canonical(names, raw.name);
    const role = canonical(roles, clean(raw.role)?.toLowerCase() ?? null);
    if (!name) warnings.push("Missing chemical name.");
    if (!role || !["reactant", "product", "reagent", "solvent", "catalyst", "analyte", "standard"].includes(role)) {
      warnings.push("Check the chemical role.");
    }
    if (raw.amount && !raw.unit) warnings.push("Amount has no unit.");
    return {
      normalizedName: name, normalizedFormula: clean(raw.formula)?.replace(/\s/g, "") || null,
      normalizedRole: role, normalizedAmount: numeric(raw.amount, warnings), normalizedUnit: canonical(units, raw.unit),
    };
  }
  if (type === "reaction") {
    const value = clean(raw.yieldValue)?.replace(/^(?:(?:isolated\s+)?yield\s*[:=]?\s*)/i, "").replace(/\s+(?:isolated\s+)?yield$/i, "") || "";
    const percent = /\s*(?:%|percent)$/i.test(value);
    const yieldValue = numeric(value.replace(/\s*(?:%|percent)$/i, ""), warnings);
    const yieldUnit = canonical(units, raw.yieldUnit) || (percent ? "%" : null);
    if (yieldValue && (!yieldUnit || (percent && yieldUnit !== "%"))) warnings.push("Check the yield unit.");
    if (yieldUnit === "%" && yieldValue && (Number(yieldValue) < 0 || Number(yieldValue) > 100)) {
      warnings.push("Yield falls outside 0–100%.");
    }
    return {
      reactionName: clean(raw.reactionName),
      normalizedTemperature: condition(raw.temperature, ["°C", "K"], warnings),
      normalizedTime: condition(raw.time, ["h", "min", "s"], warnings),
      normalizedYieldValue: yieldValue, normalizedYieldUnit: yieldUnit,
    };
  }
  const value = numeric(raw.value, warnings);
  if (!raw.value) warnings.push("Choose the value to normalize from the source row.");
  if (value && !raw.unit) warnings.push("Check whether a unit is required.");
  return {
    normalizedMeasurementType: canonical(methods, raw.measurementType),
    normalizedValue: value, normalizedUnit: canonical(units, raw.unit), subject: clean(raw.target),
  };
}

export function normalizeRecord(recordType: RecordType, rawData: Fields, updatedAt: string): NormalizedRecord {
  const warnings: string[] = [];
  const fields = fieldsFor(recordType, rawData, warnings);
  return { recordType, rawData, fields, warnings, updatedAt };
}

const aliases: Record<string, string> = {
  rawName: "name", rawRole: "role", rawAmount: "amount", rawUnit: "unit", entityType: "role",
  rawTemperature: "temperature", rawTime: "time", rawYieldValue: "yieldValue", yield_value: "yieldValue",
  yield: "yieldValue", rawYieldUnit: "yieldUnit", yield_unit: "yieldUnit", reaction_name: "reactionName",
  rawValue: "value", measurement_type: "measurementType", subject: "target",
};

export function mergeRawData(current: Fields, patch: Record<string, unknown>) {
  const data = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    const field = Object.hasOwn(aliases, key) ? aliases[key] : key;
    if (!Object.hasOwn(current, field) || (value !== null && typeof value !== "string" && typeof value !== "number")) return null;
    data[field] = value === null ? null : String(value);
  }
  return data;
}
