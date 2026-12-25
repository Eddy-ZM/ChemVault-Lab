// @vitest-environment node
import { it, expect, vi, afterEach } from "vitest";
import { analyseLabFiles } from "../src/analysis/pipeline";
import type { AnalysisUserOptions } from "../src/files/types";
import { analyseAndPersist } from "../src/api/localAnalysis";
import type { AuthorizedAnalysisUpload } from "../src/security/analysisUpload";

const options: AnalysisUserOptions = {
  uploadIntent:"Auto detect", outputLanguage:"English", generateExcel:true,
  generateJson:true, generateMarkdown:true, generateLatex:true,
};
const file = new File(["Reference reading\nDye concentration 13.70 mg/L.\nCrystal violet"], "reading.txt");
const suggestion = {
  experiment:"Calibration curve",title:"Reference reading",aim:"Invented aim",ocr:"",
  measurements:[
    {source:0,label:"Dye concentration",value:"13.70",unit:"mg/L",quote:"Dye concentration 13.70 mg/L."},
    {source:0,label:"Incorrect",value:"3.70",unit:"mg/L",quote:"Dye concentration 13.70 mg/L."},
    {source:0,label:"Cropped quote",value:"3.70",unit:"mg/L",quote:"3.70 mg/L"},
    {source:0,label:"Partial unit",value:"13.70",unit:"mg",quote:"13.70 mg"},
    {source:9,label:"Invalid",value:"15",unit:"mL",quote:"15 mL"},
  ],
  chemicals:[{source:0,name:"Crystal violet"},{source:0,name:"Unlisted material"}],
};

afterEach(() => vi.unstubAllGlobals());

it("runs once for a combined upload, filters ungrounded fields and keeps original tables",async()=>{
  const cloud=vi.fn();
  vi.stubGlobal("fetch",cloud);
  const localExtract=vi.fn(async()=>suggestion);
  const csv=new File(["trial,absorbance\n1,0.092\n2,0.150"],"table.csv");
  const r=await analyseLabFiles([file,csv],options,{AI_PROVIDER:"local",OCR_PROVIDER:"cloudflare",localExtract});
  expect(localExtract).toHaveBeenCalledOnce();
  expect(cloud).not.toHaveBeenCalled();
  expect(r.provider).toBe("local");
  expect(r.analysis.experiment_summary.aim).not.toBe("Invented aim");
  const t=r.analysis.raw_data.tables.find(x=>x.table_name==="Source-linked measurements")!;
  expect(t.rows).toHaveLength(1);
  expect(t.rows[0]).toMatchObject({Value:"13.70",Unit:"mg/L",Evidence:"Dye concentration 13.70 mg/L."});
  expect(r.analysis.raw_data.tables.some(t=>t.rows.length===2)).toBe(true);
  expect(r.analysis.reaction_table.map(x=>x.chemical_name)).toContain("Crystal violet");
  expect(r.analysis.reaction_table.map(x=>x.chemical_name)).not.toContain("Unlisted material");
  expect(r.excelBuffer?.byteLength).toBeGreaterThan(100);
});
it("keeps local OCR provisional and rejects extra images", async()=>{
  const image=new File(["placeholder"],"reading.png",{type:"image/png"});
  const localExtract=vi.fn(async()=>({...suggestion,ocr:"Dye concentration 13.70 mg/L."}));
  const r=await analyseLabFiles([image],options,{AI_PROVIDER:"local",localExtract});
  expect(r.analysis.warnings.some(w=>w.type==="ocr" && w.severity==="high")).toBe(true);
  expect(r.parsedBlocks[0].confidence).toBe("low");
  expect(r.analysis.missing_data.some(x=>x.item==="Raw data rows")).toBe(false);
  await expect(analyseLabFiles([image,image],options,{AI_PROVIDER:"local",localExtract})).rejects.toMatchObject({code:"LOCAL_AI_INPUT"});
  expect(localExtract).toHaveBeenCalledOnce();
});
it("handles a repeated OCR unit without accepting a conflicting unit", async()=>{
  const image = new File(["placeholder"],"spectrum.png",{type:"image/png"});
  const quote = "Wavelength 520 nm";
  const m = {source:0,label:"Wavelength",unit:"nm",quote};
  const localExtract = async()=>({...suggestion,ocr:quote,measurements:[
    {...m,value:"520 nm"}, {...m,value:"520 mm"}, {...m,value:"520 nm",unit:"mm"},
  ]});
  const r = await analyseLabFiles([image],options,{AI_PROVIDER:"local",localExtract});
  const rows = r.analysis.raw_data.tables.find(t=>t.table_name==="Source-linked measurements")?.rows;
  expect(rows).toHaveLength(1);
  expect(rows?.[0]).toMatchObject({Value:"520",Unit:"nm",Evidence:quote});
});
it("never silently reports a local success when the model is offline or malformed",async()=>{
  for (const localExtract of [undefined, async()=>({})]) {
    await expect(analyseLabFiles([file],options,{AI_PROVIDER:"local",localExtract})).rejects.toMatchObject({code:"LOCAL_AI_UNAVAILABLE"});
  }
});
it("returns a reservation on service failure, with no external provider fallback",async()=>{
  const releaseQuota=vi.fn();
  const upload={files:[file],session:{sub:"user-system:1"},releaseQuota} as unknown as AuthorizedAnalysisUpload;
  const external=vi.fn();
  vi.stubGlobal("fetch",external);
  await expect(analyseAndPersist({AI_PROVIDER:"deepseek"},upload,options)).rejects.toMatchObject({code:"LOCAL_AI_UNAVAILABLE"});
  expect(releaseQuota).toHaveBeenCalledOnce();
  expect(external).not.toHaveBeenCalled();
});
