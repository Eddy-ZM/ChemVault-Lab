import { z } from "zod";
import type { AIProvider, AIProviderEnv, AIStagePrompt } from "./types";
import type { LabFileLike } from "../../files/types";
import { experimentTypes, type LabAnalysis, type ParsedDocumentBlock } from "../../schemas/labSchema";
import { LocalFailure, MODEL_NAME } from "../localQueue";

const source = z.number().int().min(0).max(63);
const resultSchema = z.object({
  title: z.string().max(400), aim: z.string().max(1000), experiment: z.enum(experimentTypes),
  ocr: z.string().max(7500),
  measurements: z.array(z.object({
    source, label: z.string().max(160), value: z.string().max(64), unit: z.string().max(60), quote: z.string().max(550),
  })).max(12),
  chemicals: z.array(z.object({source, name: z.string().max(150)})).max(10),
});
type Findings = z.infer<typeof resultSchema>;

function encodeImage(bytes: Uint8Array) {
  let chars = "";
  for (let offset=0; offset<bytes.length; offset+=8192) {
    chars += String.fromCharCode(...bytes.subarray(offset, offset+8192));
  }
  return btoa(chars);
}

function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

// Budget UTF-8 bytes, not JS code units. Distribute space across blocks and
// preserve the original tables and documents for deterministic processing.
function excerpt(text: string, budget: number) {
  const bytes = new TextEncoder().encode(text.slice(0, budget));
  return new TextDecoder().decode(bytes.slice(0, budget)).replace(/\uFFFD$/, "");
}

function matchedValue(text: string, quote: string, value: string, unit: string) {
  if (!/^[+-]?\d+(?:[.,]\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return false;
  const quoteStart = text.indexOf(quote);
  if (quoteStart < 0) return false;
  // Compare boundaries in the original block, even if the quote cuts off a sign or unit.
  const start = quote.indexOf(value);
  if (start < 0 || /[0-9.,+−-]/.test(text[quoteStart + start - 1] || "")) return false;
  const end = quoteStart + start + value.length;
  if (/^(?:[0-9]|[.,][0-9]|[eE][+-]?\d)/.test(text.slice(end))) return false;
  if (!unit) return !/^[\p{L}%°µμ]/u.test(text.slice(end));
  const unitStart = end + Number(text[end] === " ");
  const unitEnd = unitStart + unit.length;
  return unitEnd <= quoteStart + quote.length && text.startsWith(unit, unitStart) &&
    !/^[\p{L}\p{N}/%°^⁻]/u.test(text.slice(unitEnd));
}

export class LocalModelProvider implements AIProvider {
  name = "local";
  private readonly env: AIProviderEnv;
  private findings?: Findings;
  private blocks: ParsedDocumentBlock[] = [];
  private shortened = false;
  private hasImage = false;

  constructor(env: AIProviderEnv) { this.env = env; }
  isConfigured() { return Boolean(this.env.localExtract); }

  // One bounded inference per analysis, shared by all seven pipeline stages.
  async prepare(input: ParsedDocumentBlock[], files: LabFileLike[]) {
    const submit = this.env.localExtract;
    if (!submit) throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
    const images = files.filter(f => /\.(?:jpe?g|png|webp)$/i.test(f.name));
    if (images.length > 1 || images.some(f => f.size > 6 * 1024 * 1024)) throw new LocalFailure("LOCAL_AI_INPUT");
    const image = images[0];
    const imageIndex = image ? input.findIndex(b => b.source_file === image.name && b.page_or_sheet === "image") : -1;
    const indexes = input.map((_, i) => i).filter(i => i === imageIndex ||
      (input[i].block_type !== "image_ocr" && input[i].content.trim() && !/^Missing readable/i.test(input[i].content)));
    if (!indexes.length) throw new LocalFailure("LOCAL_AI_INPUT");
    const chosen = indexes.slice(0,64);
    if (image && imageIndex < 0) throw new LocalFailure("LOCAL_AI_INPUT");
    if (image && !chosen.includes(imageIndex)) chosen[chosen.length-1] = imageIndex;
    this.shortened = chosen.length !== indexes.length;
    this.hasImage = Boolean(image);
    const budget = Math.floor((image ? 4500 : 10000) / chosen.length);
    this.blocks = chosen.map(i => input[i]);
    const blocks = this.blocks.map((b,id) => {
      const text = b.block_type === "image_ocr" ? "" : excerpt(b.content, budget);
      if (b.block_type !== "image_ocr" && text.length < b.content.length) this.shortened = true;
      return {id, text, kind: b.block_type};
    });
    const parsed = resultSchema.safeParse(await submit({
      blocks, image: image ? encodeImage(new Uint8Array(await image.arrayBuffer())) : undefined,
    }));
    if (!parsed.success) throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
    this.findings = parsed.data;
    if (image) {
      if (!parsed.data.ocr.trim()) throw new LocalFailure("LOCAL_AI_INPUT");
      const read: ParsedDocumentBlock = {...input[imageIndex], content:parsed.data.ocr, confidence:"low",
        metadata:{ provider:"local-vision-ocr", requires_ocr_provider:false }};
      this.blocks[chosen.indexOf(imageIndex)] = read;
      return input.map((b,i) => i === imageIndex ? read : b);
    }
    return input;
  }

  async completeJson<T>(prompt: AIStagePrompt, fallback: T): Promise<T> {
    if (!this.findings) throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
    if (prompt.stage !== "detect_experiment") return fallback;
    const f = this.findings;
    const title = normalize(f.title), aim = normalize(f.aim);
    const grounded = (value: string) => value && this.blocks.some(b => normalize(b.content).includes(value));
    return {...fallback,
      ...(grounded(title) ? {experiment_title:title} : {}),
      ...(grounded(aim) ? {aim} : {}),
      ...(f.experiment !== "Unknown / uncertain" ? {experiment_type:f.experiment} : {}),
    };
  }

  merge(analysis: LabAnalysis) {
    if (!this.findings) throw new LocalFailure("LOCAL_AI_UNAVAILABLE");
    const rows: Record<string,string>[] = [];
    let rejected = 0;
    for (const m of this.findings.measurements) {
      const b = this.blocks[m.source];
      const quote = normalize(m.quote), raw = normalize(m.value), unit = normalize(m.unit);
      // Vision can repeat the unit inside the value. Only strip the identical
      // suffix, then verify the complete number and unit against the evidence.
      const value = unit && raw.endsWith(unit) ? raw.slice(0, -unit.length).trimEnd() : raw;
      if (!b || !quote || !matchedValue(normalize(b.content), quote, value, unit)) {
        rejected++;
        continue;
      }
      rows.push({Measurement:normalize(m.label), Value:value, Unit:unit, Evidence:quote,
        Source:b.source_file+" · "+b.page_or_sheet});
    }
    if (rows.length) {
      analysis.missing_data = analysis.missing_data.filter(item => item.item !== "Raw data rows");
      analysis.raw_data.tables = analysis.raw_data.tables.filter(t => t.rows.length);
      analysis.raw_data.tables.push({table_name:"Source-linked measurements", columns:Object.keys(rows[0]),
        rows, source_reference:"See Source and Evidence in each row"});
    }
    for (const item of this.findings.chemicals) {
      const b = this.blocks[item.source], name = normalize(item.name);
      if (!b || !name || !normalize(b.content).toLowerCase().includes(name.toLowerCase())) {
        rejected++;
        continue;
      }
      if (analysis.reaction_table.some(r => r.chemical_name.toLowerCase() === name.toLowerCase())) continue;
      analysis.reaction_table.push({chemical_name:name, role:"unknown", formula:"", cas_number:"",
        molecular_weight:null, mass:null, mass_unit:"", volume:null, volume_unit:"", density:null, density_unit:"",
        concentration:null, concentration_unit:"", moles:null, equivalents:null, hazards:[],
        notes:"Name from the supplied document. Verify role and quantities.", source_reference:b.source_file+" · "+b.page_or_sheet});
    }
    if (this.hasImage) analysis.warnings.push({type:"ocr", severity:"high",
      message:"Image values are provisional. Check every digit, unit and sign against the original image."});
    if (this.shortened) analysis.warnings.push({type:"coverage",severity:"medium",
      message:"Local AI reviewed excerpts only. Check the remaining pages and rows in the source."});
    if (rejected) analysis.warnings.push({type:"evidence", severity:"medium",
      message:"Some model suggestions had no matching source evidence and were omitted."});
    analysis.experiment_summary.notes.push("UK self-hosted AI · "+MODEL_NAME+". Check extracted fields before use.");
    return analysis;
  }
}
